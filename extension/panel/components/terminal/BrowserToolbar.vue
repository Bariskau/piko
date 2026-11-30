<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { consumePickerEscape } from '../../../picker-escape.ts';
import { usePiko } from '../../stores/piko.js';
import BugCapture from './BugCapture.vue';
import StopButton from './StopButton.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const TOOLS: {
  action: Exclude<import('../../types.ts').BrowserAction, 'refresh'>;
  icon: string;
  name: string;
  label: string;
  tip: string;
}[] = [
  {
    action: 'pick',
    icon: 'pick',
    name: 'pick',
    label: 'Pick element',
    tip: 'Click one element on the page to add its details to your prompt.',
  },
  {
    action: 'grid',
    icon: 'grid',
    name: 'grid',
    label: 'Page grid',
    tip: 'Add a numbered map of the elements on this page.',
  },
  {
    action: 'shot',
    icon: 'shot',
    name: 'shot',
    label: 'Screenshot',
    tip: 'Add a screenshot of the visible page to your prompt.',
  },
  {
    action: 'region',
    icon: 'region',
    name: 'region',
    label: 'Region',
    tip: 'Drag a box on the page to add one screenshot of just that area.',
  },
  {
    action: 'frames',
    icon: 'frames',
    name: 'frames',
    label: 'Animation frames',
    tip: 'Drag over an animation to add six timed frames in one image.',
  },
];
const { session, runner } = usePiko();
// Known only after a tool, "check again" or a refused attach asked the server about this
// conversation's own tab.
const issue = computed(() => {
  const value = session.browserIssue.value;
  return value && value.sessionId === session.state.sessionId ? value.message : null;
});
const reason = computed(() =>
  !session.state.sessionId
    ? 'Start a terminal first'
    : session.state.termStatus?.code === 'other-tab'
      ? session.state.termStatus.message
      : !session.isLive()
        ? 'Terminal is not live'
        : null,
);
const picking = (action: string) => session.activePicker.value === action;
const waiting = (action: string) => runner.isBusy('browser') && !picking(action);

// One tooltip for every toolbar control. Each control describes itself with data-tip-title,
// data-tip-text and an optional data-tip-note (why it is unavailable); there is no native title,
// so only one bubble ever shows. Controls are found by geometry because a disabled button takes
// no pointer events, yet its tooltip is where the reason is explained.
const TIP_ID = 'toolbar-tip';
const SHOW_DELAY = 350;
const EDGE = 6;
const bar = ref<HTMLElement | null>(null);
const bubble = ref<HTMLElement | null>(null);
const tip = shallowRef<{ el: HTMLElement; title: string; text: string; note: string } | null>(
  null,
);
const place = ref({ left: 0, arrow: 0 });
let timer = 0;
let hovered: HTMLElement | null = null;
// The control just activated or dismissed with Escape stays quiet until the pointer moves on.
let muted: HTMLElement | null = null;

function controlAt(x: number, y: number) {
  const controls = bar.value?.querySelectorAll<HTMLElement>('[data-tip-title]') ?? [];
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    // One pixel either side covers the gap between neighbours, so the tooltip does not flicker.
    if (x >= r.left - 1 && x < r.right + 1 && y >= r.top && y < r.bottom) return el;
  }
  return null;
}
function hide() {
  window.clearTimeout(timer);
  tip.value = null;
}
async function show(el: HTMLElement) {
  window.clearTimeout(timer);
  const { tipTitle = '', tipText = '', tipNote = '' } = el.dataset;
  if (!el.isConnected || !tipTitle) return hide();
  tip.value = { el, title: tipTitle, text: tipText, note: tipNote };
  await nextTick();
  const host = bar.value;
  const box = bubble.value;
  if (!host || !box || tip.value?.el !== el) return;
  const outer = host.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const center = r.left + r.width / 2 - outer.left;
  const width = box.offsetWidth;
  const left = Math.round(
    Math.max(EDGE, Math.min(center - width / 2, outer.width - width - EDGE)),
  );
  place.value = { left, arrow: Math.round(Math.max(9, Math.min(center - left, width - 9))) };
}
function changed(el: HTMLElement) {
  const now = tip.value;
  return (
    now?.el === el &&
    (now.title !== (el.dataset.tipTitle ?? '') ||
      now.text !== (el.dataset.tipText ?? '') ||
      now.note !== (el.dataset.tipNote ?? ''))
  );
}
function onMove(event: PointerEvent) {
  if (event.pointerType === 'touch' || (event.target instanceof Node && bubble.value?.contains(event.target))) return;
  const el = controlAt(event.clientX, event.clientY);
  if (el !== muted) muted = null;
  if (el === hovered) {
    if (el && changed(el)) void show(el);
    return;
  }
  hovered = el;
  if (!el || el === muted) return hide();
  // Already reading a tooltip: follow the pointer at once. Otherwise wait for it to settle.
  if (tip.value) void show(el);
  else {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (hovered === el) void show(el);
    }, SHOW_DELAY);
  }
}
function onLeave() {
  hovered = null;
  muted = null;
  hide();
}
function dismiss() {
  muted = hovered;
  hide();
}
function keyboardFocused(el: HTMLElement) {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}
function onFocusIn(event: FocusEvent) {
  const el =
    event.target instanceof HTMLElement
      ? event.target.closest<HTMLElement>('[data-tip-title]')
      : null;
  if (el && bar.value?.contains(el) && keyboardFocused(el)) void show(el);
}
function onFocusOut(event: FocusEvent) {
  if (tip.value?.el === event.target) hide();
}
function onKey(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !tip.value) return;
  dismiss();
  if (!session.activePicker.value) consumePickerEscape(event, document);
}
onMounted(() => {
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onLeave);
  window.addEventListener('resize', hide);
});
onBeforeUnmount(() => {
  window.clearTimeout(timer);
  document.removeEventListener('keydown', onKey, true);
  window.removeEventListener('blur', onLeave);
  window.removeEventListener('resize', hide);
});
// The described control may be replaced or removed when the conversation or its state changes.
watch([() => session.state.sessionId, reason], hide);
</script>

<template>
  <footer
    id="toolbar"
    ref="bar"
    class="toolbar"
    aria-label="Browser and CLI tools"
    @pointermove="onMove"
    @pointerleave="onLeave"
    @pointerdown="dismiss"
    @click="dismiss"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <button
      v-for="tool in TOOLS"
      :key="tool.action"
      class="tool"
      type="button"
      :data-browser="tool.action"
      :data-tip-title="tool.label"
      :data-tip-text="picking(tool.action) ? 'Selecting on the page. Click to cancel.' : tool.tip"
      :data-tip-note="
        reason || issue || (waiting(tool.action) ? 'Another browser tool is running' : undefined)
      "
      :aria-label="picking(tool.action) ? 'Cancel ' + tool.label : tool.label"
      :aria-describedby="
        tip?.el.dataset.browser === tool.action
          ? TIP_ID
          : issue && !reason
            ? 'browser-notice-text'
            : undefined
      "
      :disabled="!!reason || waiting(tool.action)"
      :aria-pressed="picking(tool.action)"
      @click="picking(tool.action) ? session.cancelPicker() : session.browserAction(tool.action)"
    >
      <PixelIcon :name="tool.icon" /><span class="tool-label">{{
        picking(tool.action) ? 'cancel' : tool.name
      }}</span>
    </button>
    <button
      id="file-button"
      class="tool"
      type="button"
      data-tip-title="Add files"
      data-tip-text="Choose files or folders to pass their paths to the CLI prompt."
      :data-tip-note="reason || undefined"
      aria-label="Add files or folders"
      :aria-describedby="tip?.el.id === 'file-button' ? TIP_ID : undefined"
      :disabled="!!reason"
      @click="session.pickFiles()"
    >
      <PixelIcon name="add" /><span class="tool-label">file</span>
    </button>
    <BugCapture
      v-if="session.state.sessionId && !reason"
      :key="session.state.sessionId"
      :session-id="session.state.sessionId"
      :describedby="tip?.el.classList.contains('bug-trigger') ? TIP_ID : undefined"
    />
    <span class="tool-spacer"></span>
    <span class="run-state"
      ><StopButton :describedby="tip?.el.id === 'stop-button' ? TIP_ID : undefined"
    /></span>
    <div
      v-if="tip"
      :id="TIP_ID"
      ref="bubble"
      class="tool-tip"
      role="tooltip"
      :style="{ left: place.left + 'px', '--tip-arrow': place.arrow + 'px' }"
    >
      <strong class="tool-tip-title">{{ tip.title }}</strong>
      <span class="tool-tip-text">{{ tip.text }}</span>
      <span v-if="tip.note" class="tool-tip-note">{{ tip.note }}</span>
    </div>
  </footer>
</template>
