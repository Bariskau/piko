<script setup lang="ts">
import { ref, shallowRef, onBeforeUnmount } from 'vue';
import { bugReport, type BugReport } from '../../../../server/bug-report.ts';
import { usePiko } from '../../stores/piko.ts';
import PixelIcon from '../controls/PixelIcon.vue';

// `describedby` is the toolbar tooltip's id while that tooltip is describing this button.
const props = defineProps<{ sessionId: string; describedby?: string }>();
const { session, feedback } = usePiko();
const phase = ref<'idle' | 'starting' | 'recording' | 'stopping' | 'preview' | 'saving'>('idle');
const report = shallowRef<BugReport | null>(null);
let port: chrome.runtime.Port | null = null,
  disposed = false;
function release() {
  const p = port;
  port = null;
  p?.disconnect();
}
function reset() {
  release();
  report.value = null;
  phase.value = 'idle';
}
async function start() {
  if (phase.value !== 'idle') return;
  phase.value = 'starting';
  try {
    if (!(await session.browserReady(props.sessionId)) || disposed) {
      reset();
      return;
    }
    const p = chrome.runtime.connect({ name: 'piko-bug' });
    port = p;
    p.onDisconnect.addListener(() => {
      if (port !== p || disposed) return;
      reset();
      feedback.showError(new Error('Bug capture disconnected. No report was attached.'));
    });
    p.onMessage.addListener((m) => {
      if (port !== p || disposed) return;
      if (m?.type === 'recording') {
        phase.value = 'recording';
        return;
      }
      const parsed = bugReport.safeParse(m?.report);
      if (m?.type === 'preview' && parsed.success) {
        report.value = parsed.data;
        phase.value = 'preview';
        release();
        return;
      }
      reset();
      feedback.showError(new Error(m?.message || 'Bug capture failed.'));
    });
  } catch (e) {
    reset();
    if (!disposed) feedback.showError(e);
  }
}
function stop() {
  phase.value = 'stopping';
  port?.postMessage('stop');
}
async function attach() {
  if (!report.value || phase.value !== 'preview') return;
  phase.value = 'saving';
  try {
    await session.attachBug(props.sessionId, report.value);
    reset();
  } catch (e) {
    phase.value = 'preview';
    feedback.showError(e);
  }
}
onBeforeUnmount(() => {
  disposed = true;
  release();
});
</script>
<template>
  <button
    type="button"
    class="tool bug-trigger"
    :class="{ active: phase === 'recording' }"
    :disabled="phase !== 'idle' && phase !== 'recording'"
    :aria-label="phase === 'recording' ? 'Stop bug capture' : 'Record a bug'"
    :aria-describedby="describedby"
    :data-tip-title="phase === 'recording' ? 'Stop recording' : 'Record a bug'"
    :data-tip-text="
      phase === 'recording'
        ? 'Finish the capture and review it before adding it to the chat.'
        : 'Record this tab’s Fetch/XHR requests and JavaScript errors for up to 60 seconds.'
    "
    :data-tip-note="
      phase === 'starting'
        ? 'Starting the capture…'
        : phase === 'stopping'
          ? 'Finishing the capture…'
          : phase === 'preview' || phase === 'saving'
            ? 'Add or discard the capture above first'
            : undefined
    "
    @click="phase === 'recording' ? stop() : start()"
  >
    <PixelIcon :name="phase === 'recording' ? 'stop' : 'warning'" />
    {{
      phase === 'recording' ? 'Stop' : phase === 'starting' || phase === 'stopping' ? '…' : 'Bug'
    }}
  </button>
  <aside v-if="phase === 'recording' || report" class="bug-card" aria-label="Bug capture">
    <template v-if="!report"
      ><strong role="status">Recording this tab</strong>
      <p>Reproduce the issue, then press Stop. Auto-stops after 60s.</p></template
    >
    <template v-else>
      <strong>Bug capture · {{ Math.ceil(report.duration / 1000) }}s</strong>
      <p>
        {{ report.events.length }} events · {{ report.end
        }}<template v-if="report.omitted"> · {{ report.omitted }} omitted or incomplete</template>
      </p>
      <details v-if="report.events.length">
        <summary>Review events</summary>
        <ol>
          <li v-for="(e, i) in report.events" :key="i">
            +{{ (e.at / 1000).toFixed(1) }}s ·
            <template v-if="e.kind === 'request'"
              >{{ e.method }} {{ e.path }} · {{ e.failed ? 'failed' : e.status || 'no status' }} ·
              {{ e.duration }}ms</template
            >
            <template v-else
              >{{ e.category }}<template v-if="e.line"> · line {{ e.line }}</template></template
            >
          </li>
        </ol>
      </details>
      <p v-else>No matching activity observed during this recording.</p>
      <small>Top-page Fetch/XHR and JS errors only. No bodies, headers or raw logs.</small>
      <div class="bug-actions">
        <button class="button" :disabled="phase === 'saving'" @click="reset">Discard</button>
        <button class="button add" :disabled="phase === 'saving'" @click="attach">
          Add to chat
        </button>
      </div>
    </template>
  </aside>
</template>
<style scoped>
.bug-trigger.active {
  color: var(--err);
}
.bug-card {
  position: absolute;
  z-index: 5;
  bottom: 100%;
  inset-inline: 6px;
  background: var(--bar);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: 10px 12px;
  white-space: normal;
  max-height: 50vh;
  overflow: auto;
}
.bug-card strong {
  color: var(--hi);
}
.bug-card p {
  margin: 4px 0;
}
.bug-card small {
  color: var(--muted);
}
.bug-card summary {
  cursor: pointer;
  color: var(--link);
}
.bug-card ol {
  max-height: 15vh;
  overflow: auto;
  padding-left: 20px;
  overflow-wrap: anywhere;
}
.bug-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 6px;
}
.bug-actions .add {
  background: var(--accent);
  color: var(--on-accent);
}
</style>
