<script setup lang="ts">
import type { PropType } from 'vue';
import type { Project } from '../../types.ts';
import type { SourceGuide } from '../../../../shared/source.ts';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.ts';
import PixelIcon from '../controls/PixelIcon.vue';
import RadioGroup from '../controls/RadioGroup.vue';

// The per-project run guide: what was detected, the command the backend supplied, and opt-in
// manual setup. Nothing here runs a command; copy only writes text to the clipboard. Commands are
// shown as supplied: only a passed page check (owned by SourceLink) confirms source links.
type CopyTarget = 'command' | 'prefix';
const props = defineProps({
  project: { type: Object as PropType<Project>, required: true },
  // The bound page passed this project's page check.
  linked: { type: Boolean, default: false },
});
const { source } = usePiko();
const id = computed(() => props.project.id);
const entry = computed(() => source.state.guides?.get(id.value) || {});
const guide = computed(() => entry.value.data || null);
const commands = computed(() => guide.value?.commands || []);
// Unsupported tooling still runs with its normal command; Piko then inspects the page DOM only.
const supported = computed(() => guide.value?.supported !== false);

// Chosen script (by name); defaults to the first returned command.
const chosen = ref<string | null>(null);
const selected = computed(
  () => commands.value.find((c) => c.name === chosen.value) || commands.value[0] || null,
);
const commandText = computed(() => selected.value?.command || '');
const chosenScript = computed({
  get: () => selected.value?.name || '',
  set: (value) => (chosen.value = value),
});
const prefix = computed(() => guide.value?.commandPrefix || '');
// The prefix is the main command only when there is no script to offer and the tooling is
// supported; otherwise it sits behind a disclosure.
const prefixPrimary = computed(() => !commands.value.length && !!prefix.value && supported.value);
const prefixExtra = computed(() => !!prefix.value && !prefixPrimary.value);

// What discovery actually reported; placeholders are shown as "not detected", never guessed.
const stack = computed(() => {
  const parts: string[] = [];
  for (const raw of [guide.value?.framework, guide.value?.bundler]) {
    const value = (raw || '').trim();
    if (!value || /^(unknown|none|null)$/i.test(value)) continue;
    if (!parts.some((p) => p.toLowerCase() === value.toLowerCase())) parts.push(value);
  }
  return parts.join(' · ');
});
const mode = computed(() => {
  if (props.linked)
    return { icon: 'check', cls: 'accent', text: 'Source links verified on this page' };
  if (supported.value)
    return { icon: 'link', cls: 'muted', text: 'Source links possible · not verified yet' };
  return { icon: 'off', cls: 'muted', text: 'Browser inspection · optional source adapter' };
});
const title = computed(() => {
  if (commands.value.length) return supported.value ? 'Run in a terminal' : 'Start your dev server';
  return supported.value ? 'No dev script found' : 'Start your dev server as usual';
});
const hints = computed(() => {
  const g = guide.value;
  if (!g) return [];
  const list: { mark: string; label: string; text: string; warn: boolean }[] = [];
  const step = (text: string) =>
    list.push({ mark: String(list.length + 1), label: '', text, warn: false });
  if (!supported.value) {
    step(
      commands.value.length
        ? 'Runs as supplied. Your usual command works too.'
        : 'Any dev command works.',
    );
    step('Open your page: Piko inspects its DOM.');
  } else {
    if (commands.value.length) step('Run it in the project folder.');
    else if (prefix.value) step('Type your own dev command after it.');
    else step('Start your dev server as usual.');
    step('Reload your page, then check it below.');
  }
  const reason = g.reason || (supported.value ? '' : 'Tooling not recognised.');
  if (reason) list.push({ mark: '!', label: 'Warning: ', text: reason, warn: true });
  if (g.note) list.push({ mark: '!', label: 'Project note: ', text: g.note, warn: true });
  return list;
});

// Copy feedback, scoped to one target and invalidated by any project or command change.
const copyState = ref<{ target: CopyTarget; ok: boolean; message: string } | null>(null);
const commandEl = ref<HTMLElement | null>(null);
// Only one prefix box is rendered at a time (primary or disclosure), so one ref serves both.
const prefixEl = ref<HTMLElement | null>(null);
const customOpen = ref(false);
let copyToken = 0;
let copyTimer = 0;
function resetCopy() {
  copyToken++;
  clearTimeout(copyTimer);
  copyState.value = null;
}
onBeforeUnmount(resetCopy);

// Manual plugin: only Vite and webpack have one. A detected bundler limits the choice to its own
// snippet; unknown or custom tooling may pick, and never needs it for browser inspection.
const BUNDLERS = [
  { value: 'vite', label: 'Vite' },
  { value: 'webpack', label: 'Webpack' },
] as const;
const manual = computed<Partial<SourceGuide['manual']>>(() => guide.value?.manual || {});
const detected = computed(() => {
  const b = String(guide.value?.bundler || '')
    .trim()
    .toLowerCase();
  return BUNDLERS.find((o) => b === o.value || b.startsWith(o.value + ' '))?.value || null;
});
const manualOptions = computed(() =>
  BUNDLERS.filter((b) => manual.value[b.value] && (!detected.value || detected.value === b.value)),
);
const manualPick = ref<'vite' | 'webpack' | null>(null);
const manualBundler = computed({
  get: () =>
    manualOptions.value.find((o) => o.value === manualPick.value)?.value ||
    manualOptions.value[0]?.value ||
    null,
  set: (value) => (manualPick.value = value),
});
const manualSnippet = computed(() =>
  manualBundler.value ? manual.value[manualBundler.value] : '',
);

watch(id, () => {
  chosen.value = null;
  manualPick.value = null;
  customOpen.value = false;
  resetCopy();
});
watch(() => selected.value?.command, resetCopy);
watch(id, (value) => source.loadGuide?.(value), { immediate: true });

function setCustomOpen(event: Event) {
  if (event.target instanceof HTMLDetailsElement) customOpen.value = event.target.open;
}
function retry() {
  source.loadGuide?.(id.value);
}

function selectText(el: HTMLElement | null) {
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
}
async function copy(target: CopyTarget) {
  const text = target === 'prefix' ? prefix.value : commandText.value;
  if (!text) return;
  const token = ++copyToken;
  const projectId = id.value;
  clearTimeout(copyTimer);
  const stale = () => token !== copyToken || projectId !== id.value;
  try {
    if (!globalThis.isSecureContext || !globalThis.navigator?.clipboard?.writeText)
      throw new Error('clipboard unavailable');
    await globalThis.navigator.clipboard.writeText(text);
    if (stale()) return;
    copyState.value = {
      target,
      ok: true,
      message: target === 'prefix' ? 'Copied. Add your dev command after it.' : 'Copied.',
    };
    copyTimer = setTimeout(() => {
      if (token === copyToken) copyState.value = null;
    }, 4000);
  } catch {
    if (stale()) return;
    // No timer here: the message and the selection stay until the user acts.
    copyState.value = {
      target,
      ok: false,
      message: 'Couldn’t copy. The text is selected: press ⌘C or Ctrl+C.',
    };
    await nextTick();
    if (!stale()) selectText(target === 'prefix' ? prefixEl.value : commandEl.value);
  }
}
const copied = (target: CopyTarget) => copyState.value?.target === target && copyState.value.ok;
const copyMessage = (target: CopyTarget) =>
  copyState.value?.target === target ? copyState.value.message : '';
</script>

<template>
  <div class="rg" role="group" :aria-label="'Run guide · ' + project.name">
    <p v-if="!guide && entry.loading" class="muted small">
      <PixelIcon name="loading" /> reading dev scripts…
    </p>
    <div v-if="entry.error" class="rg-error" role="alert">
      <span class="err">{{ 'Couldn’t load the run guide: ' + entry.error }}</span
      >{{ ' '
      }}<button
        type="button"
        class="link"
        :aria-disabled="!!entry.loading"
        @click="!entry.loading && retry()"
      >
        <PixelIcon :name="entry.loading ? 'loading' : 'refresh'" />{{
          entry.loading ? ' retrying…' : ' retry'
        }}
      </button>
    </div>

    <template v-if="guide">
      <dl class="rg-facts">
        <div>
          <dt>stack</dt>
          <dd :class="{ muted: !stack }">{{ stack || 'not detected' }}</dd>
        </div>
        <div>
          <dt>mode</dt>
          <dd :class="mode.cls"><PixelIcon :name="mode.icon" /> {{ mode.text }}</dd>
        </div>
        <div v-if="guide.cwd">
          <dt>folder</dt>
          <dd>
            <code :title="guide.cwd">{{ guide.cwd }}</code>
          </dd>
        </div>
      </dl>

      <h4 class="rg-title">{{ title }}</h4>

      <template v-if="commands.length">
        <label v-if="commands.length > 1" class="rg-pick">
          <span class="muted small">Dev script</span>
          <select
            v-model="chosenScript"
            class="select rg-select"
            :aria-label="'Dev script for ' + project.name"
            @keydown.up.stop
            @keydown.down.stop
          >
            <option v-for="c in commands" :key="c.name" :value="c.name">
              {{ c.usual ? `${c.name} · ${c.usual}` : c.name }}
            </option>
          </select>
        </label>
        <div class="rg-cmd">
          <div class="rg-cmd-text">
            <span class="rg-prompt" aria-hidden="true">$</span
            ><code ref="commandEl">{{ commandText }}</code>
          </div>
          <button
            type="button"
            class="rg-copy"
            :class="{ 'is-done': copied('command') }"
            :aria-label="'Copy command for ' + project.name"
            @click="copy('command')"
          >
            <PixelIcon :name="copied('command') ? 'check' : 'copy'" /><span>{{
              copied('command') ? 'copied' : 'copy'
            }}</span>
          </button>
        </div>
        <p
          class="rg-copy-status"
          :class="copyState?.ok ? 'accent' : 'warn'"
          role="status"
          aria-live="polite"
        >
          {{ copyMessage('command') }}
        </p>
      </template>

      <template v-else-if="prefixPrimary">
        <div class="rg-cmd">
          <div class="rg-cmd-text">
            <span class="rg-prompt" aria-hidden="true">$</span
            ><code
              ><span ref="prefixEl">{{ prefix }}</span
              ><span class="rg-placeholder" aria-hidden="true"> ‹your dev command›</span></code
            ><span class="sr-only">, followed by your own dev command</span>
          </div>
          <button
            type="button"
            class="rg-copy"
            :class="{ 'is-done': copied('prefix') }"
            :aria-label="'Copy command prefix for ' + project.name"
            @click="copy('prefix')"
          >
            <PixelIcon :name="copied('prefix') ? 'check' : 'copy'" /><span>{{
              copied('prefix') ? 'copied' : 'copy prefix'
            }}</span>
          </button>
        </div>
        <p
          class="rg-copy-status"
          :class="copyState?.ok ? 'accent' : 'warn'"
          role="status"
          aria-live="polite"
        >
          {{ copyMessage('prefix') }}
        </p>
      </template>

      <ol class="rg-comments" aria-label="What to do next">
        <li v-for="hint in hints" :key="hint.mark + hint.text" :class="{ 'is-warn': hint.warn }">
          <span class="rg-hash" aria-hidden="true"># {{ hint.mark }}</span
          ><span class="rg-txt"
            ><span v-if="hint.label" class="sr-only">{{ hint.label }}</span
            >{{ hint.text }}</span
          >
        </li>
      </ol>

      <div v-if="prefixExtra || manualOptions.length || manual.note" class="rg-disclosures">
        <details v-if="prefixExtra" class="disclosure" :open="customOpen" @toggle="setCustomOpen">
          <summary>
            <PixelIcon class="disclosure-caret" name="caret-right" />
            {{ supported ? 'Use another command' : 'Optional Piko prefix' }}
          </summary>
          <div class="rg-disc-body">
            <p>
              {{
                supported
                  ? 'Put this before your own dev command. Piko doesn’t run or check what you add.'
                  : 'Runs as supplied before your own dev command. It may not add source files here.'
              }}
            </p>
            <div class="rg-cmd">
              <div class="rg-cmd-text">
                <span class="rg-prompt" aria-hidden="true">$</span
                ><code
                  ><span ref="prefixEl">{{ prefix }}</span
                  ><span class="rg-placeholder" aria-hidden="true"> ‹your dev command›</span></code
                ><span class="sr-only">, followed by your own dev command</span>
              </div>
              <button
                type="button"
                class="rg-copy"
                :class="{ 'is-done': copied('prefix') }"
                :aria-label="'Copy command prefix for ' + project.name"
                @click="copy('prefix')"
              >
                <PixelIcon :name="copied('prefix') ? 'check' : 'copy'" /><span>{{
                  copied('prefix') ? 'copied' : 'copy prefix'
                }}</span>
              </button>
            </div>
            <p
              class="rg-copy-status"
              :class="copyState?.ok ? 'accent' : 'warn'"
              role="status"
              aria-live="polite"
            >
              {{ copyMessage('prefix') }}
            </p>
          </div>
        </details>

        <details v-if="manualOptions.length || manual.note" class="disclosure">
          <summary>
            <PixelIcon class="disclosure-caret" name="caret-right" /> Manual plugin (Vite or webpack
            only)
          </summary>
          <div class="rg-disc-body">
            <p>Use these examples if your custom dev server loads a Vite or webpack config.</p>
            <RadioGroup
              v-if="manualOptions.length > 1"
              v-model="manualBundler"
              label="Bundler"
              :name="'manual:' + project.id"
              :options="manualOptions"
            />
            <pre v-if="manualSnippet" class="log rg-snippet">{{ manualSnippet }}</pre>
            <p v-if="manual.note" class="rg-manual-note">{{ manual.note }}</p>
          </div>
        </details>
      </div>
    </template>
  </div>
</template>

<style scoped>
.rg {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.rg-facts {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 11.5px;
  line-height: 1.5;
  min-width: 0;
}
.rg-facts > div {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.rg-facts dt {
  flex: none;
  width: 6ch;
  color: var(--dim);
}
.rg-facts dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.rg-facts code {
  font: inherit;
  color: var(--fg);
}
.rg-title {
  margin: 4px 0 0;
  font-size: inherit;
  font-weight: 400;
  color: var(--hi);
}
.rg-error {
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.rg-error .link {
  white-space: nowrap;
}
.rg-pick {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.rg-select {
  font: inherit;
  font-size: 12px;
  border-radius: 0;
  min-width: 0;
  max-width: 100%;
  text-overflow: ellipsis;
}
.rg-cmd {
  display: flex;
  align-items: stretch;
  min-width: 0;
  background: var(--term-bg);
  border: 1px solid var(--border);
  border-left: 2px solid var(--accent);
}
.rg-cmd-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  gap: 8px;
  padding: 7px 10px;
  font-size: 12px;
  line-height: 1.5;
  max-height: 9.5em;
  overflow-y: auto;
}
.rg-prompt {
  flex: none;
  color: var(--accent);
  user-select: none;
}
.rg-cmd code {
  font: inherit;
  color: var(--hi);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-width: 0;
}
.rg-placeholder {
  color: var(--dim);
  user-select: none;
}
.rg-copy {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 10px;
  border-left: 1px solid var(--border);
  color: var(--muted);
  font-size: 11.5px;
  white-space: nowrap;
}
.rg-copy:hover,
.rg-copy:focus-visible {
  color: var(--hi);
  background: var(--panel);
}
.rg-copy.is-done {
  color: var(--accent);
}
.rg-copy-status {
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.rg-copy-status:empty {
  display: none;
}
.rg-comments {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.rg-comments li {
  display: flex;
  gap: 8px;
  min-width: 0;
}
.rg-hash {
  flex: none;
  color: var(--dim);
  user-select: none;
}
.rg-txt {
  min-width: 0;
  overflow-wrap: anywhere;
}
.rg-comments .is-warn .rg-txt {
  color: var(--warn);
}
.rg-disclosures {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
}
.rg-disc-body {
  margin: 6px 0 0;
  padding: 6px 10px;
  background: var(--bar);
  border: 1px solid var(--line);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.rg-snippet {
  margin: 0;
  max-height: 220px;
  color: var(--fg);
}
.rg-manual-note {
  color: var(--warn);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
/* Narrow panels: the command keeps the full width and its copy button moves underneath. */
@media (max-width: 380px) {
  .rg-cmd {
    flex-direction: column;
  }
  .rg-copy {
    border-left: 0;
    border-top: 1px solid var(--border);
  }
  .rg-disc-body {
    padding: 6px 8px;
  }
}
</style>
