import type { SignalingSocket } from '@fishjam-cloud/ts-client';
import { NativeModule, type EventSubscription, requireNativeModule } from 'expo-modules-core';

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

type NativeEvents = {
  open: (event: { socketId: string }) => void;
  message: (event: { socketId: string; data: string }) => void;
  close: (event: { socketId: string; code: number; reason: string; wasClean: boolean }) => void;
  error: (event: { socketId: string; message: string }) => void;
};

declare class FishjamSignalingSocketModule extends NativeModule<NativeEvents> {
  connect(socketId: string, url: string): void;
  send(socketId: string, dataBase64: string): void;
  close(socketId: string, code?: number, reason?: string): void;
}

let nativeModule: FishjamSignalingSocketModule | null | undefined;

function getNative(): FishjamSignalingSocketModule | null {
  if (nativeModule !== undefined) return nativeModule;
  try {
    nativeModule = requireNativeModule<FishjamSignalingSocketModule>('FishjamSignalingSocket');
    return nativeModule;
  } catch {
    nativeModule = null;
    return null;
  }
}

function bytesToBase64(data: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

type Listener = (event: Event) => void;

/**
 * WebSocket-compatible socket that pings every 15 s on Android (OkHttp) and iOS
 * (URLSessionWebSocketTask). Falls back to `globalThis.WebSocket` when the native
 * module is not linked (for example Expo Go before a rebuild).
 */
export function createSignalingWebSocket(url: string): SignalingSocket {
  const native = getNative();
  if (!native) {
    return new WebSocket(url);
  }

  const socketId = `fj-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let readyState = CONNECTING;
  const openListeners = new Set<Listener>();
  const messageListeners = new Set<Listener>();
  const closeListeners = new Set<Listener>();
  const errorListeners = new Set<Listener>();
  const subscriptions: EventSubscription[] = [];

  const emit = (listeners: Set<Listener>, event: Event) => {
    for (const listener of listeners) listener(event);
  };

  subscriptions.push(
    native.addListener('open', (event) => {
      if (event.socketId !== socketId || readyState !== CONNECTING) return;
      readyState = OPEN;
      emit(openListeners, { type: 'open' } as Event);
    }),
  );
  subscriptions.push(
    native.addListener('message', (event) => {
      if (event.socketId !== socketId || readyState !== OPEN) return;
      emit(messageListeners, {
        type: 'message',
        data: base64ToArrayBuffer(event.data),
      } as MessageEvent);
    }),
  );
  subscriptions.push(
    native.addListener('close', (event) => {
      if (event.socketId !== socketId) return;
      if (readyState === CLOSED) return;
      readyState = CLOSED;
      for (const sub of subscriptions) sub.remove();
      emit(closeListeners, {
        type: 'close',
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      } as CloseEvent);
    }),
  );
  subscriptions.push(
    native.addListener('error', (event) => {
      if (event.socketId !== socketId) return;
      emit(errorListeners, { type: 'error' } as Event);
    }),
  );

  native.connect(socketId, url);

  const socket: SignalingSocket = {
    get readyState() {
      return readyState;
    },
    binaryType: 'arraybuffer',
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
      if (readyState !== OPEN) return;
      if (typeof data === 'string' || (typeof Blob !== 'undefined' && data instanceof Blob)) {
        throw new Error('Fishjam signaling socket only sends binary frames');
      }
      native.send(socketId, bytesToBase64(data as ArrayBuffer | ArrayBufferView));
    },
    close(code?: number, reason?: string) {
      if (readyState === CLOSING || readyState === CLOSED) return;
      readyState = CLOSING;
      native.close(socketId, code, reason);
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = listener as Listener;
      if (type === 'open') openListeners.add(fn);
      else if (type === 'message') messageListeners.add(fn);
      else if (type === 'close') closeListeners.add(fn);
      else if (type === 'error') errorListeners.add(fn);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = listener as Listener;
      if (type === 'open') openListeners.delete(fn);
      else if (type === 'message') messageListeners.delete(fn);
      else if (type === 'close') closeListeners.delete(fn);
      else if (type === 'error') errorListeners.delete(fn);
    },
  };

  return socket;
}
