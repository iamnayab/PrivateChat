import { Injectable } from '@angular/core';
import { BehaviorSubject, Subscription } from 'rxjs';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ActiveCall, Role } from '../models/chat.models';
import { SocketService } from './socket.service';

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

@Injectable({
  providedIn: 'root'
})
export class WebRtcService {
  private peerConnection: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;

  public activeCall$ = new BehaviorSubject<ActiveCall | null>(null);
  public localStream$ = new BehaviorSubject<MediaStream | null>(null);
  public remoteStream$ = new BehaviorSubject<MediaStream | null>(null);

  private callTimer: any = null;
  private disconnectRecoveryTimer: any = null;
  private subs = new Subscription();

  // ICE candidate buffering & call state tracking for cross-network reliability
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private pendingOffer: RTCSessionDescriptionInit | null = null;
  private isInitiator = false;
  private iceRestartAttempted = false;

  // Cached ICE/TURN server list fetched from backend
  private cachedIceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  private iceCacheExpiresAt = 0;

  constructor(
    private socketService: SocketService,
    private snackBar: MatSnackBar
  ) {
    this.initSocketListeners();
    this.prefetchIceServers();
  }

  showWarning(message: string): void {
    this.snackBar.open(message, 'Close', {
      duration: 3500,
      verticalPosition: 'top',
      horizontalPosition: 'center',
      panelClass: ['warning-snackbar']
    });
  }

  private prefetchIceServers(): void {
    this.getIceServers().catch(() => {});
  }

  private async getIceServers(): Promise<RTCIceServer[]> {
    const now = Date.now();
    if (this.cachedIceServers.length > 0 && this.iceCacheExpiresAt > now) {
      return this.cachedIceServers;
    }

    const endpoint = window.location.port === '4200'
      ? 'http://localhost:3000/api/ice-servers'
      : '/api/ice-servers';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);

    try {
      const resp = await fetch(endpoint, { signal: controller.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
          this.cachedIceServers = data.iceServers;
          this.iceCacheExpiresAt = now + 5 * 60 * 1000;
          return this.cachedIceServers;
        }
      }
    } catch {
      clearTimeout(timer);
    }

    return this.cachedIceServers.length > 0 ? this.cachedIceServers : DEFAULT_STUN_SERVERS;
  }

  private initSocketListeners(): void {
    // 1. Incoming Call
    this.subs.add(
      this.socketService.incomingCall$.subscribe((incoming) => {
        const current = this.activeCall$.value;
        if (current && current.status !== 'idle' && current.status !== 'ended') {
          this.socketService.rejectCall({ toRole: incoming.fromRole });
          return;
        }

        this.pendingIceCandidates = [];
        this.pendingOffer = incoming.offer;
        this.isInitiator = false;
        this.iceRestartAttempted = false;

        // Pre-warm ICE servers while the phone rings so Accept is instant
        this.prefetchIceServers();

        this.activeCall$.next({
          callId: incoming.callId,
          partnerRole: incoming.fromRole,
          partnerName: incoming.fromName,
          isVideo: incoming.isVideo,
          status: 'incoming',
          durationSeconds: 0,
          isMuted: false,
          isVideoEnabled: incoming.isVideo,
          isIceConnected: false
        });
      })
    );

    // 2. Call Answered (Caller side)
    this.subs.add(
      this.socketService.callAnswered$.subscribe(async ({ answer, callId }) => {
        const current = this.activeCall$.value;
        if (!this.peerConnection || !current) return;
        if (callId && current.callId && callId !== current.callId) return;

        try {
          await this.peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
          await this.flushPendingIceCandidates();
          this.setConnectedState();
        } catch (err) {
          console.error('Error setting remote description:', err);
        }
      })
    );

    // 3. ICE Candidate (Buffered until remoteDescription is set)
    this.subs.add(
      this.socketService.iceCandidate$.subscribe(async ({ candidate, callId }) => {
        const current = this.activeCall$.value;
        if (!candidate || !current || current.status === 'idle' || current.status === 'ended') {
          return;
        }
        if (callId && current.callId && callId !== current.callId) {
          return;
        }

        if (this.peerConnection && this.peerConnection.remoteDescription) {
          try {
            await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
          } catch (err) {
            console.warn('Error adding ICE candidate:', err);
          }
        } else {
          this.pendingIceCandidates.push(candidate);
        }
      })
    );

    // 4. ICE Restart / Renegotiation Signaling
    this.subs.add(
      this.socketService.renegotiate$.subscribe(async ({ sdp, type, fromRole, callId }) => {
        const current = this.activeCall$.value;
        if (!this.peerConnection || !sdp || !current) return;
        if (callId && current.callId && callId !== current.callId) return;

        try {
          if (type === 'offer') {
            await this.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
            await this.flushPendingIceCandidates();
            const answer = await this.peerConnection.createAnswer();
            const tunedAnswer = this.tuneOpusSdp(answer);
            await this.peerConnection.setLocalDescription(tunedAnswer);
            this.socketService.sendRenegotiate({
              toRole: fromRole || current.partnerRole,
              sdp: this.peerConnection.localDescription,
              type: 'answer',
              callId: current.callId
            });
          } else if (type === 'answer') {
            await this.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
            await this.flushPendingIceCandidates();
          }
        } catch (err) {
          console.warn('Renegotiation error:', err);
        }
      })
    );

    // 5. Call Ended / Rejected / Failed
    this.subs.add(
      this.socketService.callEnded$.subscribe(() => {
        this.cleanupCall('ended');
      })
    );

    this.subs.add(
      this.socketService.callRejected$.subscribe(() => {
        this.showWarning('Call was declined.');
        this.cleanupCall('ended');
      })
    );

    this.subs.add(
      this.socketService.callFailed$.subscribe(({ reason }) => {
        this.showWarning(reason === 'partner_offline' ? 'Partner is currently offline.' : 'Call failed.');
        this.cleanupCall('ended');
      })
    );
  }

  async startCall(partnerRole: Role, isVideo: boolean): Promise<void> {
    const callId = crypto.randomUUID ? crypto.randomUUID() : `call-${Date.now()}`;
    const partnerName = partnerRole === 'he' ? 'Harry' : 'Elira';

    this.pendingIceCandidates = [];
    this.pendingOffer = null;
    this.isInitiator = true;
    this.iceRestartAttempted = false;

    this.activeCall$.next({
      callId,
      partnerRole,
      partnerName,
      isVideo,
      status: 'calling',
      durationSeconds: 0,
      isMuted: false,
      isVideoEnabled: isVideo,
      isIceConnected: false
    });

    try {
      const [iceServers] = await Promise.all([
        this.getIceServers(),
        this.acquireUserMedia(isVideo)
      ]);

      // Disable audio track during 'calling' state so voice does NOT leak before call is answered
      if (this.localStream) {
        this.localStream.getAudioTracks().forEach((track) => {
          track.enabled = false;
        });
      }

      this.createPeerConnection(partnerRole, callId, iceServers);

      if (this.localStream) {
        this.localStream.getTracks().forEach((track) => {
          this.peerConnection?.addTrack(track, this.localStream!);
        });
        await this.applyLowLatencySenderParams();
      }

      const offer = await this.peerConnection!.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: isVideo
      });
      const tunedOffer = this.tuneOpusSdp(offer);

      await this.peerConnection!.setLocalDescription(tunedOffer);

      this.socketService.callUser({
        toRole: partnerRole,
        offer: this.peerConnection!.localDescription || tunedOffer,
        isVideo,
        callId
      });
    } catch (err: any) {
      console.error('Failed to start call:', err);
      this.showWarning('Could not access microphone/camera: ' + (err.message || err));
      this.cleanupCall('ended');
    }
  }

  async acceptCall(incomingOffer?: any): Promise<void> {
    const call = this.activeCall$.value;
    const offerToUse = incomingOffer || this.pendingOffer;
    if (!call || !offerToUse) return;
    this.pendingOffer = null;

    try {
      const [iceServers] = await Promise.all([
        this.getIceServers(),
        this.acquireUserMedia(call.isVideo)
      ]);

      this.createPeerConnection(call.partnerRole, call.callId, iceServers);

      if (this.localStream) {
        this.localStream.getTracks().forEach((track) => {
          this.peerConnection?.addTrack(track, this.localStream!);
        });
        await this.applyLowLatencySenderParams();
      }

      await this.peerConnection!.setRemoteDescription(new RTCSessionDescription(offerToUse));
      await this.flushPendingIceCandidates();

      const answer = await this.peerConnection!.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: call.isVideo
      });
      const tunedAnswer = this.tuneOpusSdp(answer);
      await this.peerConnection!.setLocalDescription(tunedAnswer);

      this.socketService.answerCall({
        toRole: call.partnerRole,
        answer: this.peerConnection!.localDescription || tunedAnswer,
        callId: call.callId
      });

      this.setConnectedState();
    } catch (err: any) {
      console.error('Failed to accept call:', err);
      this.showWarning('Error accepting call: ' + (err.message || err));
      this.rejectCall();
    }
  }

  rejectCall(): void {
    const call = this.activeCall$.value;
    if (call) {
      this.socketService.rejectCall({ toRole: call.partnerRole });
    }
    this.cleanupCall('ended');
  }

  endCall(): void {
    const call = this.activeCall$.value;
    if (call) {
      this.socketService.endCall({ toRole: call.partnerRole, reason: 'hangup' });
    }
    this.cleanupCall('ended');
  }

  toggleAudio(): boolean {
    if (!this.localStream) return false;
    const audioTrack = this.localStream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.enabled = !audioTrack.enabled;
      const call = this.activeCall$.value;
      if (call) {
        this.activeCall$.next({ ...call, isMuted: !audioTrack.enabled });
      }
      return audioTrack.enabled;
    }
    return false;
  }

  toggleVideo(): boolean {
    if (!this.localStream) return false;
    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.enabled = !videoTrack.enabled;
      const call = this.activeCall$.value;
      if (call) {
        this.activeCall$.next({ ...call, isVideoEnabled: videoTrack.enabled });
      }
      return videoTrack.enabled;
    }
    return false;
  }

  private async acquireUserMedia(video: boolean): Promise<void> {
    this.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 }
      },
      video: video
        ? {
            width: { ideal: 640, max: 854 },
            height: { ideal: 480, max: 480 },
            frameRate: { ideal: 24, max: 30 },
            facingMode: 'user'
          }
        : false
    });
    this.localStream$.next(this.localStream);
  }

  private createPeerConnection(partnerRole: Role, callId: string, iceServers: RTCIceServer[]): void {
    this.peerConnection = new RTCPeerConnection({
      iceServers,
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    });

    // Single persistent MediaStream per call so <audio>/<video> elements don't reset jitter buffers
    this.remoteStream = new MediaStream();
    this.remoteStream$.next(this.remoteStream);

    this.peerConnection.ontrack = (event) => {
      if (!this.remoteStream) {
        this.remoteStream = new MediaStream();
      }

      if (!this.remoteStream.getTracks().some((t) => t.id === event.track.id)) {
        this.remoteStream.addTrack(event.track);
      }

      // Minimize receiver jitter buffer delay for real-time responsiveness
      this.applyLowLatencyReceiverParams(event.receiver);

      // Re-emit the SAME MediaStream reference so subscribers detect new tracks without recreating srcObject
      this.remoteStream$.next(this.remoteStream);
    };

    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        this.socketService.sendIceCandidate({
          toRole: partnerRole,
          candidate: event.candidate,
          callId
        });
      }
    };

    this.peerConnection.oniceconnectionstatechange = () => {
      const iceState = this.peerConnection?.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        this.clearDisconnectRecovery();
        this.iceRestartAttempted = false;
        this.markIceConnected();
      } else if (iceState === 'disconnected') {
        this.scheduleDisconnectRecovery(partnerRole, callId);
      } else if (iceState === 'failed') {
        this.handleIceFailure(partnerRole, callId);
      }
    };

    this.peerConnection.onconnectionstatechange = () => {
      const connState = this.peerConnection?.connectionState;
      if (connState === 'connected') {
        this.clearDisconnectRecovery();
        this.iceRestartAttempted = false;
        this.markIceConnected();
      } else if (connState === 'disconnected') {
        this.scheduleDisconnectRecovery(partnerRole, callId);
      } else if (connState === 'failed') {
        this.handleIceFailure(partnerRole, callId);
      }
    };
  }

  private async flushPendingIceCandidates(): Promise<void> {
    if (!this.peerConnection || !this.peerConnection.remoteDescription) return;
    if (this.pendingIceCandidates.length === 0) return;

    const queued = [...this.pendingIceCandidates];
    this.pendingIceCandidates = [];

    for (const candidate of queued) {
      try {
        await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('Error flushing queued ICE candidate:', err);
      }
    }
  }

  private async applyLowLatencySenderParams(): Promise<void> {
    if (!this.peerConnection) return;
    const senders = this.peerConnection.getSenders();

    for (const sender of senders) {
      const kind = sender.track?.kind;
      if (!kind) continue;

      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }

        if (kind === 'video') {
          params.degradationPreference = 'maintain-framerate';
          params.encodings[0].maxBitrate = 550_000;
          params.encodings[0].maxFramerate = 24;
        } else if (kind === 'audio') {
          params.encodings[0].maxBitrate = 48_000;
        }

        (params.encodings[0] as any).networkPriority = 'high';
        (params.encodings[0] as any).priority = 'high';
        await sender.setParameters(params);
      } catch {
        // Some browsers restrict certain encoding fields; fail silently
      }
    }
  }

  private applyLowLatencyReceiverParams(receiver?: RTCRtpReceiver): void {
    if (!receiver) return;
    try {
      const rec = receiver as any;
      if ('playoutDelayHint' in rec) {
        rec.playoutDelayHint = 0;
      }
      if ('jitterBufferTarget' in rec) {
        rec.jitterBufferTarget = 0;
      }
    } catch {
      // Optional Chromium optimization
    }
  }

  private tuneOpusSdp(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
    if (!description?.sdp) return description;
    try {
      let sdp = description.sdp;
      const opusMatch = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
      if (opusMatch) {
        const pt = opusMatch[1];
        const fmtpRegex = new RegExp(`a=fmtp:${pt} ([^\\r\\n]+)`, 'i');
        if (fmtpRegex.test(sdp)) {
          sdp = sdp.replace(fmtpRegex, (_m, existing) => {
            let updated = existing;
            if (!updated.includes('minptime=')) updated += ';minptime=10';
            if (!updated.includes('useinbandfec=')) updated += ';useinbandfec=1';
            return `a=fmtp:${pt} ${updated}`;
          });
        }
      }
      return { type: description.type, sdp };
    } catch {
      return description;
    }
  }

  private clearDisconnectRecovery(): void {
    if (this.disconnectRecoveryTimer) {
      clearTimeout(this.disconnectRecoveryTimer);
      this.disconnectRecoveryTimer = null;
    }
  }

  private scheduleDisconnectRecovery(partnerRole: Role, callId: string): void {
    if (this.disconnectRecoveryTimer) return;
    this.disconnectRecoveryTimer = setTimeout(async () => {
      this.disconnectRecoveryTimer = null;
      const iceState = this.peerConnection?.iceConnectionState;
      const connState = this.peerConnection?.connectionState;
      if (iceState === 'connected' || iceState === 'completed' || connState === 'connected') {
        return;
      }
      await this.handleIceFailure(partnerRole, callId);
    }, 3500);
  }

  private async handleIceFailure(partnerRole: Role, callId: string): Promise<void> {
    if (!this.peerConnection) return;

    if (this.isInitiator && !this.iceRestartAttempted) {
      this.iceRestartAttempted = true;
      try {
        if (typeof this.peerConnection.restartIce === 'function') {
          this.peerConnection.restartIce();
        }
        const offer = await this.peerConnection.createOffer({ iceRestart: true });
        const tunedOffer = this.tuneOpusSdp(offer);
        await this.peerConnection.setLocalDescription(tunedOffer);
        this.socketService.sendRenegotiate({
          toRole: partnerRole,
          sdp: this.peerConnection.localDescription || tunedOffer,
          type: 'offer',
          callId
        });

        // Give the ICE restart up to 6 seconds to recover before ending call
        this.clearDisconnectRecovery();
        this.disconnectRecoveryTimer = setTimeout(() => {
          const iceState = this.peerConnection?.iceConnectionState;
          const connState = this.peerConnection?.connectionState;
          if (iceState !== 'connected' && iceState !== 'completed' && connState !== 'connected') {
            this.showWarning('Call connection lost. Check network or TURN config.');
            this.cleanupCall('ended');
          }
        }, 6000);
        return;
      } catch {
        // Fall through to cleanup
      }
    }

    // Callee waits briefly for initiator's ICE restart before giving up
    if (!this.isInitiator && !this.iceRestartAttempted) {
      this.iceRestartAttempted = true;
      this.clearDisconnectRecovery();
      this.disconnectRecoveryTimer = setTimeout(() => {
        const iceState = this.peerConnection?.iceConnectionState;
        const connState = this.peerConnection?.connectionState;
        if (iceState !== 'connected' && iceState !== 'completed' && connState !== 'connected') {
          this.showWarning('Call connection lost. Check network or TURN config.');
          this.cleanupCall('ended');
        }
      }, 7000);
      return;
    }

    this.showWarning('Call connection failed across networks.');
    this.cleanupCall('ended');
  }

  private setConnectedState(): void {
    const call = this.activeCall$.value;
    const iceAlreadyConnected =
      this.peerConnection?.iceConnectionState === 'connected' ||
      this.peerConnection?.iceConnectionState === 'completed' ||
      this.peerConnection?.connectionState === 'connected';

    if (call) {
      this.activeCall$.next({
        ...call,
        status: 'connected',
        isIceConnected: Boolean(call.isIceConnected || iceAlreadyConnected)
      });
    }

    // Un-mute local microphone once answered
    if (this.localStream) {
      const isMuted = this.activeCall$.value?.isMuted || false;
      this.localStream.getAudioTracks().forEach((track) => {
        track.enabled = !isMuted;
      });
    }

    if (iceAlreadyConnected) {
      this.markIceConnected();
    }
  }

  private markIceConnected(): void {
    const call = this.activeCall$.value;
    if (!call || call.status !== 'connected') return;

    if (!call.isIceConnected) {
      this.activeCall$.next({ ...call, isIceConnected: true });
    }

    if (!this.callTimer) {
      this.callTimer = setInterval(() => {
        const c = this.activeCall$.value;
        if (c && c.status === 'connected' && c.isIceConnected) {
          this.activeCall$.next({ ...c, durationSeconds: c.durationSeconds + 1 });
        }
      }, 1000);
    }
  }

  private cleanupCall(_status: 'idle' | 'ended' = 'idle'): void {
    this.clearDisconnectRecovery();
    this.pendingIceCandidates = [];
    this.pendingOffer = null;
    this.isInitiator = false;
    this.iceRestartAttempted = false;

    if (this.callTimer) {
      clearInterval(this.callTimer);
      this.callTimer = null;
    }

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        track.stop();
        track.enabled = false;
      });
      this.localStream = null;
      this.localStream$.next(null);
    }

    if (this.peerConnection) {
      this.peerConnection.ontrack = null;
      this.peerConnection.onicecandidate = null;
      this.peerConnection.oniceconnectionstatechange = null;
      this.peerConnection.onconnectionstatechange = null;
      this.peerConnection.close();
      this.peerConnection = null;
    }

    this.remoteStream = null;
    this.remoteStream$.next(null);

    const call = this.activeCall$.value;
    if (call) {
      this.activeCall$.next({ ...call, status: 'ended', isIceConnected: false });
      setTimeout(() => {
        if (this.activeCall$.value?.callId === call.callId && this.activeCall$.value?.status === 'ended') {
          this.activeCall$.next(null);
        }
      }, 900);
    } else {
      this.activeCall$.next(null);
    }
  }

  formatDuration(seconds: number): string {
    const mins = Math.floor(seconds / 60).toString().padStart(2, '0');
    const secs = (seconds % 60).toString().padStart(2, '0');
    return `${mins}:${secs}`;
  }
}
