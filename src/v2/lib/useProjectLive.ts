import { useEffect, useRef, useState } from 'react';
import { LIVE_CLIENT_ID } from '../../lib/live';

export interface ProjectLiveChange {
  reason: string;
  itemId?: string;
}

/**
 * Listen to one project's change feed and call `onChange` for each change
 * another tab, the assistant or a background worker made. Changes this tab's
 * own requests caused are skipped: the page already shows them. Reconnects
 * with backoff; returns whether the feed is connected right now, so a caller
 * can fall back to polling while it is not.
 */
export function useProjectLive(projectId: string | undefined, onChange: (change: ProjectLiveChange) => void): boolean {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!projectId || typeof WebSocket === 'undefined') return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${protocol}://${window.location.host}/api/projects/${encodeURIComponent(projectId)}/live`);
      socket = ws;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        attempt = 0;
        setConnected(true);
      };
      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        try {
          const data = JSON.parse(event.data);
          if (data?.type !== 'project.changed' || data.projectId !== projectId) return;
          if (data.origin && data.origin === LIVE_CLIENT_ID) return;
          onChangeRef.current({ reason: String(data.reason ?? ''), itemId: data.itemId });
        } catch {
          // Not a change event.
        }
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        setConnected(false);
        if (disposed) return;
        const delay = Math.min(1000 * 2 ** attempt, 15_000);
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => {
      disposed = true;
      setConnected(false);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
        socket = null;
      }
    };
  }, [projectId]);

  return connected;
}
