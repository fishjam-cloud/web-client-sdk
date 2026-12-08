import type { FishjamClient } from "@fishjam-cloud/ts-client";
import { useCallback, useEffect, useRef, useState } from "react";

import type { PeerStatus } from "../../types/public";

export const usePeerStatus = (client: FishjamClient) => {
  const [peerStatus, setPeerStatus] = useState<PeerStatus>("idle");
  const peerStatusRef = useRef<PeerStatus>("idle");
  const getLatestPeerStatus = useCallback(() => peerStatusRef.current, []);

  useEffect(() => {
    const updatePeerStatus = (status: PeerStatus) => {
      peerStatusRef.current = status;
      setPeerStatus(status);
    };
    const setConnecting = () => {
      updatePeerStatus("connecting");
    };
    const setError = () => {
      updatePeerStatus("error");
    };
    const setJoined = () => {
      updatePeerStatus("connected");
    };
    const setDisconnected = () => {
      updatePeerStatus("idle");
    };

    const setJoinedIfNotReconnecting = () => {
      // During reconnect, stay `connecting` until `reconnected` (tracks may still be restoring).
      if (client.isReconnecting()) return;
      setJoined();
    };
    const setErrorIfNotReconnecting = () => {
      if (client.isReconnecting()) return;
      setError();
    };

    client.on("connectionStarted", setConnecting);
    client.on("reconnectionStarted", setConnecting);
    client.on("reconnected", setJoined);
    client.on("joined", setJoinedIfNotReconnecting);
    client.on("authError", setError);
    client.on("joinError", setError);
    client.on("connectionError", setErrorIfNotReconnecting);
    client.on("disconnected", setDisconnected);

    return () => {
      client.off("connectionStarted", setConnecting);
      client.off("reconnectionStarted", setConnecting);
      client.off("reconnected", setJoined);
      client.off("joined", setJoinedIfNotReconnecting);
      client.off("authError", setError);
      client.off("joinError", setError);
      client.off("connectionError", setErrorIfNotReconnecting);
      client.off("disconnected", setDisconnected);
    };
  }, [client]);

  return { peerStatus, getLatestPeerStatus };
};
