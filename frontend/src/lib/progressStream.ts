/// 작업 진행률 SSE 스트림 구독 — /progress/{tid} (0.5s 푸시, completed/error 시 서버가 종료)
/// onEvent가 "stop"을 반환하면 클라이언트가 스트림을 조기 종료.
export async function watchTaskProgress(
  tid: string,
  onEvent: (st: { status?: string; stage?: string; progress?: number; [k: string]: unknown }) => "stop" | void,
  backend: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const resp = await fetch(`${backend}/progress/${encodeURIComponent(tid)}`, { signal });
    if (!resp.ok || !resp.body) return;
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        try {
          const st = JSON.parse(line.slice(6));
          if (st.status === "notfound") return;
          if (onEvent(st) === "stop") return;
        } catch {}
      }
    }
  } catch {
    // aborted 또는 네트워크 오류 — 조용히 종료
  }
}
