export interface WsMessagePayload {
  event: string;
  payload: unknown;
}

export function createWfiSocketClient(handlers: {
  onMessage: (msg: WsMessagePayload) => void;
  onStatusChange: (connected: boolean) => void;
}): () => void {
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let closedByCaller = false;
  let attempt = 0;

  function connect(): void {
    if (closedByCaller) {
      return;
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws`;
    socket = new WebSocket(url);

    socket.onopen = () => {
      attempt = 0;
      handlers.onStatusChange(true);
    };

    socket.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsMessagePayload;
        if (parsed && typeof parsed.event === 'string') {
          handlers.onMessage(parsed);
        }
      } catch {
        // ignore malformed payload
      }
    };

    socket.onclose = () => {
      handlers.onStatusChange(false);
      if (closedByCaller) {
        return;
      }
      attempt += 1;
      const delay = Math.min(10000, 1000 * 2 ** Math.min(attempt, 3));
      reconnectTimer = window.setTimeout(connect, delay);
    };

    socket.onerror = () => {
      handlers.onStatusChange(false);
    };
  }

  connect();

  return () => {
    closedByCaller = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
    }
    if (socket) {
      socket.close();
      socket = null;
    }
  };
}
