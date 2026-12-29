import { statsEmitter, getActiveRequests, getActiveProviders } from "@/lib/db/index.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = {
    closed: false,
    keepalive: null,
    onAbort: null,
    send: null,
    sendPending: null,
    sendActivity: null,
    pushing: false,
    needsPush: false,
  };

  // Next.js does not reliably invoke ReadableStream.cancel() on disconnect.
  // The request signal is the reliable cleanup path for process-wide listeners.
  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    signal?.removeEventListener("abort", state.onAbort);
    if (state.send) statsEmitter.off("update", state.send);
    if (state.sendPending) statsEmitter.off("pending", state.sendPending);
    if (state.sendActivity) statsEmitter.off("activity", state.sendActivity);
    if (state.keepalive) clearInterval(state.keepalive);
  };

  const stream = new ReadableStream({
    async start(controller) {
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      const fail = (error) => {
        if (state.closed) return;
        cleanup();
        try { controller.error(error); } catch { /* already closed */ }
      };

      // The small activity frame must not wait for batched usage updates.
      state.sendActivity = () => {
        if (state.closed) return;
        try {
          controller.enqueue(encoder.encode(`event: activity\ndata: ${JSON.stringify(getActiveProviders())}\n\n`));
        } catch (error) {
          fail(error);
        }
      };
      statsEmitter.on("activity", state.sendActivity);
      state.sendActivity();

      // Coalesce update bursts and only read the small live request ring.
      const push = async () => {
        if (state.closed) return;
        if (state.pushing) {
          state.needsPush = true;
          return;
        }
        state.pushing = true;
        try {
          const live = await getActiveRequests();
          if (!state.closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(live)}\n\n`));
        } catch (error) {
          fail(error);
        } finally {
          state.pushing = false;
          if (state.needsPush && !state.closed) {
            state.needsPush = false;
            queueMicrotask(push);
          }
        }
      };

      state.send = push;
      state.sendPending = push;

      await push();
      if (state.closed) return;

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.sendPending);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch (error) {
          fail(error);
        }
      }, 25000);
    },

    cancel: cleanup,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
