// OpenCode plugin example: forwards session lifecycle events to `tt hook opencode <event>`
// Uses execFileSync with an explicit argv array (never invokes a shell).
import { execFileSync } from 'node:child_process';

function emitHook(rawEvent, payload) {
  execFileSync('tt', ['hook', 'opencode', rawEvent], {
    input: JSON.stringify(payload || {}),
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 5000,
  });
}

export const TrackingTaskPlugin = async () => ({
  event: async ({ event }) => {
    if (!event || !event.type) return;
    if (event.type === 'session.idle' || event.type === 'session.error') {
      emitHook(event.type, {
        session_id: event.properties?.sessionID || null,
        summary: event.properties?.message || null,
      });
    }
  },
});
