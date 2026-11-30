<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, shallowRef, ref, provide } from 'vue';
import PixelIcon from './components/controls/PixelIcon.vue';
import { developmentBuild } from '../messages.ts';
import { openPanelApi } from './connection-key.ts';
import { createServiceConnection, START_COMMAND, type ConnectionState } from './connection.ts';
import ConnectedChat from './ConnectedChat.vue';
import { createApi } from './api.ts';
defineOptions({ name: 'PikoPanel' });
const tabId = Number(new URLSearchParams(location.search).get('tabId'));
const state = shallowRef<ConnectionState>({
  connected: false,
  connection: null,
  generation: 0,
  message: 'Connecting…',
});
const copied = ref('');
const notice = computed(() => {
  const { message, connection } = state.value;
  if (/invalid local connection|forbidden|unauthorized/i.test(message))
    return {
      title: 'Connection rejected',
      hint: 'Check that Chrome and the CLI are using the same Piko installation, then retry.',
    };
  if (connection || message.startsWith('Reconnecting'))
    return {
      title: 'Reconnecting…',
      hint: 'Keep this panel open. Piko will reconnect automatically.',
    };
  if (/native host|native messaging/i.test(message))
    return {
      title: 'Bridge unavailable',
      hint: 'Chrome cannot reach the local bridge. If the CLI is already running, leave it open and retry.',
    };
  if (message.startsWith('Connecting'))
    return { title: 'Connecting…', hint: 'Checking the connection to your local CLI.' };
  if (/start the matching piko cli|did not answer|service disconnected/i.test(message))
    return {
      title: 'Waiting for Piko',
      hint: 'Start the matching CLI in a terminal. This panel reconnects automatically.',
    };
  return { title: 'Cannot connect', hint: 'Check the connection details below, then retry.' };
});
let copyTimer: ReturnType<typeof setTimeout> | undefined;
// The keyed chat opens its transport once per connection generation.
function openApi() {
  if (!state.value.connection) throw new Error('Piko is offline.');
  return createApi(state.value.connection, tabId);
}
provide(openPanelApi, openApi);
const controller = createServiceConnection({
  runtime: chrome.runtime,
  tabId,
  update: (next) => {
    state.value = next;
  },
});
async function copy() {
  try {
    await navigator.clipboard.writeText(START_COMMAND);
    copied.value = 'Copied';
  } catch {
    copied.value = 'Select and copy the command.';
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copied.value = '';
  }, 2400);
}
onMounted(() => controller.start());
onBeforeUnmount(() => {
  clearTimeout(copyTimer);
  controller.dispose();
});
</script>
<template>
  <ConnectedChat v-if="state.connection" v-show="state.connected" :key="state.generation" />
  <main v-if="!state.connected" class="offline">
    <section class="card" aria-labelledby="connection-title">
      <div class="eyebrow"><i></i> PIKO / CONNECTION</div>
      <img class="sprite" src="/piko-mascot.svg" alt="" />
      <h1 id="connection-title" aria-live="polite">{{ notice.title }}</h1>
      <p>{{ notice.hint }}</p>
      <template v-if="notice.title === 'Waiting for Piko' || notice.title === 'Bridge unavailable'">
        <div class="caption">
          {{ developmentBuild ? 'IF STOPPED · FROM PIKO-CLI' : 'IF STOPPED · TERMINAL' }}
        </div>
        <div class="command">
          <span aria-hidden="true">$</span><code>{{ START_COMMAND }}</code>
          <button class="copy" @click="copy" aria-label="Copy start command">
            <PixelIcon :name="copied === 'Copied' ? 'check' : 'copy'" />{{ copied || 'Copy' }}
          </button>
        </div>
      </template>
      <div class="foot">
        <details v-if="!state.message.startsWith('Connecting')">
          <summary>Connection details</summary>
          {{ state.message }}
        </details>
        <button class="retry" @click="controller.retryNow()">
          <PixelIcon name="refresh" /> Retry
        </button>
      </div>
    </section>
  </main>
</template>
<style scoped>
.offline {
  height: 100dvh;
  overflow: auto;
  display: grid;
  align-items: center;
  padding: clamp(12px, 4vw, 28px);
  background-color: var(--term-bg);
  background-image: radial-gradient(var(--line) 1px, transparent 1px);
  background-size: 12px 12px;
}
.card {
  min-width: 0;
  width: 100%;
  max-width: 420px;
  margin: auto;
  padding: clamp(14px, 5vw, 26px);
  background: var(--bar);
  border: 1px solid var(--border);
  box-shadow: 4px 4px 0 var(--term-bg);
}
.eyebrow,
.caption {
  color: var(--muted);
  font-size: 10px;
  letter-spacing: 0.09em;
}
.eyebrow {
  display: flex;
  align-items: center;
  gap: 9px;
}
.eyebrow i {
  width: 7px;
  height: 7px;
  background: var(--warn);
}
.sprite {
  display: block;
  width: 60px;
  height: 48px;
  object-fit: contain;
  image-rendering: pixelated;
  margin: 24px 0 12px;
  animation: idle 1.6s steps(1, end) infinite;
}
@keyframes idle {
  50% {
    transform: translateY(-3px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .sprite {
    animation: none;
  }
}
h1 {
  font-size: clamp(18px, 5vw, 24px);
  line-height: 1.25;
  color: var(--hi);
  margin: 0;
}
p {
  color: var(--muted);
  margin: 8px 0 22px;
}
.command,
.foot,
.copy,
.retry {
  display: flex;
  align-items: center;
  gap: 8px;
}
.command {
  background: var(--term-bg);
  border: 1px solid var(--border);
  margin-top: 5px;
  padding: 6px 6px 6px 10px;
  color: var(--accent);
  flex-wrap: wrap;
}
code {
  user-select: all;
  color: var(--hi);
  font: inherit;
}
.copy,
.retry {
  padding: 4px 8px;
  color: var(--accent);
}
.copy {
  margin-left: auto;
  background: var(--bar);
  border: 1px solid var(--border);
}
.foot {
  justify-content: space-between;
  margin-top: 16px;
  font-size: 11px;
  color: var(--muted);
}
.foot details {
  min-width: 0;
  overflow-wrap: anywhere;
}
.foot summary {
  cursor: pointer;
}
.retry {
  flex-shrink: 0;
  margin-left: auto;
  border: 1px solid var(--border);
}
button:focus-visible {
  outline: 2px solid var(--accent);
}
button:hover {
  background: var(--sel);
}
</style>
