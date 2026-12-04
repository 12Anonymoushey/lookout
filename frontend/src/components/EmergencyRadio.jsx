import { useCallback, useEffect, useRef, useState } from 'react';
import { socket } from '../services/socket.js';

const PEER_CONFIGURATION = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

function peerKey(remoteId, transmissionId) {
  return `${transmissionId}:${remoteId}`;
}

export default function EmergencyRadio() {
  const peerConnectionsRef = useRef(new Map());
  const pendingCandidatesRef = useRef(new Map());
  const remoteAudioRef = useRef(new Map());
  const localStreamRef = useRef(null);
  const audioContextRef = useRef(null);
  const transmissionIdRef = useRef('');
  const pendingAcksRef = useRef(new Map());
  const pressSequenceRef = useRef(0);
  const startingRef = useRef(false);
  const joinedRef = useRef(false);
  const mountedRef = useRef(false);
  const startRef = useRef(null);
  const stopRef = useRef(null);
  const toastTimerRef = useRef(null);
  const [recording, setRecording] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = useCallback((message, action = false) => {
    window.clearTimeout(toastTimerRef.current);
    setToast(message ? { message, action } : null);
    if (message) {
      toastTimerRef.current = window.setTimeout(() => setToast(null), action ? 10000 : 4000);
    }
  }, []);

  const closePeer = useCallback((key) => {
    const entry = peerConnectionsRef.current.get(key);
    if (entry) {
      entry.peerConnection.onicecandidate = null;
      entry.peerConnection.ontrack = null;
      entry.peerConnection.onconnectionstatechange = null;
      entry.peerConnection.close();
      peerConnectionsRef.current.delete(key);
    }
    const audio = remoteAudioRef.current.get(key);
    if (audio) {
      audio.source?.disconnect();
      remoteAudioRef.current.delete(key);
    }
    pendingCandidatesRef.current.delete(key);
  }, []);

  const closeTransmissionPeers = useCallback((transmissionId) => {
    for (const [key, entry] of peerConnectionsRef.current) {
      if (entry.transmissionId === transmissionId) closePeer(key);
    }
  }, [closePeer]);

  const acknowledgeAudio = useCallback((entry) => {
    if (entry.acknowledged || !socket.connected) return;
    entry.acknowledged = true;
    socket.emit('radio:received', {
      target: entry.from,
      transmissionId: entry.transmissionId,
    });
  }, []);

  const getAudioContext = useCallback(async () => {
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return null;
    if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
      audioContextRef.current = new AudioContextConstructor();
    }
    if (audioContextRef.current.state === 'suspended') {
      await audioContextRef.current.resume();
    }
    return audioContextRef.current.state === 'running' ? audioContextRef.current : null;
  }, []);

  const enablePendingAudio = useCallback(async () => {
    const audioContext = await getAudioContext().catch(() => null);
    if (!audioContext) return false;
    let enabled = false;
    for (const entry of remoteAudioRef.current.values()) {
      try {
        if (!entry.source) {
          entry.source = audioContext.createMediaStreamSource(entry.stream);
          entry.source.connect(audioContext.destination);
        }
        acknowledgeAudio(entry);
        enabled = true;
      } catch {
        continue;
      }
    }
    return enabled;
  }, [acknowledgeAudio, getAudioContext]);

  const connectIncomingAudio = useCallback(async (entry) => {
    const audioContext = await getAudioContext().catch(() => null);
    if (!audioContext) {
      showToast('Incoming radio audio needs your tap to play.', true);
      return;
    }
    try {
      if (!entry.source) {
        entry.source = audioContext.createMediaStreamSource(entry.stream);
        entry.source.connect(audioContext.destination);
      }
      acknowledgeAudio(entry);
    } catch {
      showToast('Incoming radio audio could not be played.', true);
    }
  }, [acknowledgeAudio, getAudioContext, showToast]);

  const createPeerConnection = useCallback((remoteId, transmissionId, localStream = null) => {
    const key = peerKey(remoteId, transmissionId);
    const existing = peerConnectionsRef.current.get(key);
    if (existing) return existing.peerConnection;

    const peerConnection = new RTCPeerConnection(PEER_CONFIGURATION);
    peerConnectionsRef.current.set(key, { peerConnection, remoteId, transmissionId });
    if (localStream) {
      localStream.getAudioTracks().forEach((track) => peerConnection.addTrack(track, localStream));
    }

    peerConnection.onicecandidate = ({ candidate }) => {
      if (candidate) {
        socket.emit('radio:signal', { target: remoteId, transmissionId, candidate });
      }
    };
    peerConnection.ontrack = ({ streams, track }) => {
      if (remoteAudioRef.current.has(key)) return;
      const entry = {
        stream: streams[0] ?? new MediaStream([track]),
        source: null,
        from: remoteId,
        transmissionId,
        acknowledged: false,
      };
      remoteAudioRef.current.set(key, entry);
      connectIncomingAudio(entry);
    };
    peerConnection.onconnectionstatechange = () => {
      if (peerConnection.connectionState === 'failed') {
        showToast('Radio connection failed. Check your network and try again.');
        closePeer(key);
      }
    };
    return peerConnection;
  }, [closePeer, connectIncomingAudio, showToast]);

  const handleSignal = useCallback(async ({ from, transmissionId, description, candidate } = {}) => {
    if (!from || !transmissionId) return;
    const key = peerKey(from, transmissionId);
    let entry = peerConnectionsRef.current.get(key);
    if (description?.type === 'offer' && !entry) {
      createPeerConnection(from, transmissionId);
      entry = peerConnectionsRef.current.get(key);
    }
    if (!entry) {
      if (candidate) {
        const queued = pendingCandidatesRef.current.get(key) ?? [];
        queued.push(candidate);
        pendingCandidatesRef.current.set(key, queued);
      }
      return;
    }

    const { peerConnection } = entry;
    try {
      if (description) {
        await peerConnection.setRemoteDescription(description);
        const queued = pendingCandidatesRef.current.get(key) ?? [];
        pendingCandidatesRef.current.delete(key);
        for (const queuedCandidate of queued) {
          await peerConnection.addIceCandidate(queuedCandidate);
        }
        if (description.type === 'offer') {
          const answer = await peerConnection.createAnswer();
          await peerConnection.setLocalDescription(answer);
          socket.emit('radio:signal', {
            target: from,
            transmissionId,
            description: peerConnection.localDescription,
          });
        }
      }
      if (candidate) {
        if (peerConnection.remoteDescription) {
          await peerConnection.addIceCandidate(candidate);
        } else {
          const queued = pendingCandidatesRef.current.get(key) ?? [];
          queued.push(candidate);
          pendingCandidatesRef.current.set(key, queued);
        }
      }
    } catch {
      showToast('Could not establish the radio connection. Try again.');
      closePeer(key);
    }
  }, [closePeer, createPeerConnection, showToast]);

  const stopTransmission = useCallback(() => {
    pressSequenceRef.current += 1;
    startingRef.current = false;
    const transmissionId = transmissionIdRef.current;
    transmissionIdRef.current = '';
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setRecording(false);
    setToast((current) => current?.message === 'Transmitting live…' ? null : current);

    if (transmissionId) {
      if (socket.connected) socket.emit('radio:end', { transmissionId });
      closeTransmissionPeers(transmissionId);
    }
  }, [closeTransmissionPeers]);

  const startTransmission = useCallback(async () => {
    if (startingRef.current || localStreamRef.current) return;
    const pressSequence = ++pressSequenceRef.current;
    startingRef.current = true;
    enablePendingAudio();

    if (!socket.connected || !joinedRef.current) {
      startingRef.current = false;
      showToast('Emergency radio is not connected. Please try again.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
      startingRef.current = false;
      showToast('Live radio audio is not supported by this browser.');
      return;
    }

    let stream;
    let startedTransmissionId = '';
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (pressSequence !== pressSequenceRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        if (mountedRef.current) showToast('Microphone ready. Hold the radio button again to transmit.');
        return;
      }
      localStreamRef.current = stream;

      const response = await new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('Radio server did not respond.')), 5000);
        socket.emit('radio:peers', (result) => {
          window.clearTimeout(timeout);
          resolve(result);
        });
      });
      if (pressSequence !== pressSequenceRef.current) return;
      if (!response?.ok) throw new Error('Could not join the driver radio.');
      if (!response.peerIds.length) {
        stream.getTracks().forEach((track) => track.stop());
        localStreamRef.current = null;
        showToast('No other drivers are online to receive this transmission.');
        return;
      }

      const transmissionId = globalThis.crypto?.randomUUID?.()
        ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      startedTransmissionId = transmissionId;
      transmissionIdRef.current = transmissionId;
      setRecording(true);
      const ackTimeout = window.setTimeout(() => {
        pendingAcksRef.current.delete(transmissionId);
        showToast('No other driver received the transmission.');
      }, 8000);
      pendingAcksRef.current.set(transmissionId, ackTimeout);
      showToast('Transmitting live…');

      await Promise.all(response.peerIds.map(async (remoteId) => {
        const peerConnection = createPeerConnection(remoteId, transmissionId, stream);
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);
        if (transmissionIdRef.current === transmissionId) {
          socket.emit('radio:signal', {
            target: remoteId,
            transmissionId,
            description: peerConnection.localDescription,
          });
        }
      }));
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      if (localStreamRef.current === stream) localStreamRef.current = null;
      if (pressSequence === pressSequenceRef.current) {
        if (startedTransmissionId) {
          if (socket.connected) socket.emit('radio:end', { transmissionId: startedTransmissionId });
          closeTransmissionPeers(startedTransmissionId);
          const ackTimeout = pendingAcksRef.current.get(startedTransmissionId);
          if (ackTimeout) window.clearTimeout(ackTimeout);
          pendingAcksRef.current.delete(startedTransmissionId);
        }
        if (transmissionIdRef.current === startedTransmissionId) transmissionIdRef.current = '';
        setRecording(false);
        showToast(error?.message || 'Could not start the emergency radio.');
      } else if (startedTransmissionId) {
        closeTransmissionPeers(startedTransmissionId);
      }
    } finally {
      if (pressSequence === pressSequenceRef.current) startingRef.current = false;
    }
  }, [closeTransmissionPeers, createPeerConnection, enablePendingAudio, showToast]);

  startRef.current = startTransmission;
  stopRef.current = stopTransmission;

  const retryAudio = useCallback(async () => {
    if (await enablePendingAudio()) showToast('Radio audio is enabled.');
  }, [enablePendingAudio, showToast]);

  useEffect(() => {
    mountedRef.current = true;
    const joinRoom = () => {
      joinedRef.current = false;
      socket.emit('radio:join', (result) => {
        joinedRef.current = Boolean(result?.ok);
        if (!joinedRef.current) showToast('Could not connect to the driver radio.');
      });
    };
    const handleReceived = ({ transmissionId } = {}) => {
      const timeout = pendingAcksRef.current.get(transmissionId);
      if (!timeout) return;
      window.clearTimeout(timeout);
      pendingAcksRef.current.delete(transmissionId);
      showToast('Another driver received your transmission.');
    };
    const handleEnded = ({ from, transmissionId } = {}) => {
      if (from && transmissionId) closePeer(peerKey(from, transmissionId));
    };
    const handleDisconnect = () => {
      joinedRef.current = false;
      stopTransmission();
      for (const key of peerConnectionsRef.current.keys()) closePeer(key);
      showToast('Radio disconnected.');
    };
    const handleStart = () => startRef.current?.();
    const handleStop = () => stopRef.current?.();
    const unlockAudio = () => { enablePendingAudio(); };

    socket.on('connect', joinRoom);
    socket.on('disconnect', handleDisconnect);
    socket.on('radio:signal', handleSignal);
    socket.on('radio:received', handleReceived);
    socket.on('radio:end', handleEnded);
    document.addEventListener('pointerdown', unlockAudio, true);
    document.addEventListener('keydown', unlockAudio, true);
    window.addEventListener('lookout-radio-start', handleStart);
    window.addEventListener('lookout-radio-stop', handleStop);
    if (socket.connected) joinRoom();

    return () => {
      window.removeEventListener('lookout-radio-start', handleStart);
      window.removeEventListener('lookout-radio-stop', handleStop);
      document.removeEventListener('pointerdown', unlockAudio, true);
      document.removeEventListener('keydown', unlockAudio, true);
      socket.off('connect', joinRoom);
      socket.off('disconnect', handleDisconnect);
      socket.off('radio:signal', handleSignal);
      socket.off('radio:received', handleReceived);
      socket.off('radio:end', handleEnded);
      mountedRef.current = false;
      pressSequenceRef.current += 1;
      startingRef.current = false;
      const transmissionId = transmissionIdRef.current;
      if (socket.connected) {
        if (transmissionId) socket.emit('radio:end', { transmissionId });
        socket.emit('radio:leave');
      }
      transmissionIdRef.current = '';
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
      for (const key of peerConnectionsRef.current.keys()) closePeer(key);
      for (const timeout of pendingAcksRef.current.values()) window.clearTimeout(timeout);
      pendingAcksRef.current.clear();
      window.clearTimeout(toastTimerRef.current);
      audioContextRef.current?.close();
      audioContextRef.current = null;
    };
  }, [closePeer, enablePendingAudio, handleSignal, showToast]);

  if (!toast) return null;
  return (
    <div role="status" className="lo-toast fixed left-1/2 top-20 z-[9999] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-xl border border-emerald-500 bg-white px-4 py-3 text-xs font-semibold text-slate-900">
      <span>{toast.message}</span>
      {toast.action && (
        <button type="button" onClick={retryAudio} className="shrink-0 rounded-lg bg-slate-100 px-2 py-1 text-[10px] font-bold">
          Enable audio
        </button>
      )}
      {recording && <span className="sr-only">Transmitting</span>}
    </div>
  );
}
