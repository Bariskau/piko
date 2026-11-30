<script setup lang="ts">
import type { PropType } from 'vue';
import type { Project } from '../../types.ts';
import { computed, ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import CheckLine from '../controls/CheckLine.vue';
import PixelIcon from '../controls/PixelIcon.vue';
import RadioGroup from '../controls/RadioGroup.vue';
import SourceRunGuide from './SourceRunGuide.vue';
import SourceDocker from './SourceDocker.vue';
import SourceLocal from './SourceLocal.vue';

// Two separate answers live here and are never mixed:
//  - the page check asks the bound page whether it carries this project's source links;
//  - the advanced inspection reads Docker, dev scripts and the adapter config. It never looks at
//    the page, so nothing it reports counts as verified on its own.
const RUNTIMES = [
  { value: 'docker', label: 'Docker' },
  { value: 'local', label: 'Local server' },
];
const props = defineProps({ project: { type: Object as PropType<Project>, required: true } });
const { source, workspace } = usePiko();
const p = computed(() => props.project);
const entry = computed(() => source.state.entries.get(p.value.id) || {});
const data = computed(() => entry.value.data);
const busy = computed(() => source.isBusy(p.value));
const docker = computed(() => data.value?.docker || { containers: [] });
const containers = computed(() => docker.value.containers || []);
const local = computed(() => data.value?.local || { running: false });
const linking = computed<import('../../types.ts').SourceLinking>(
  () => data.value?.linking || { state: 'not-configured' },
);
const mode = computed({
  get: () => source.mode(p.value, containers.value),
  set: (value) => source.setMode(p.value, value),
});
const localLabel = computed(() =>
  `Piko-launched ${local.value.manager || ''} run ${local.value.script || ''}`.replace('  ', ' '),
);
// Tooling the run guide reports as unsupported needs none of the advanced setup.
const inspectionOnly = computed(
  () => source.state.guides.get(p.value.id)?.data?.supported === false,
);

// ── Page check ──
const online = computed(() => workspace.state.connection === 'connected');
const browser = computed(() => workspace.state.boot?.browser);
const bound = computed(() => !!browser.value?.connected);
const pageKey = computed(() =>
  bound.value
    ? `${browser.value?.id ?? ''}|${browser.value?.url ?? ''}|${browser.value?.pageVersion ?? ''}`
    : '',
);
const pageLabel = computed(() => {
  const url = browser.value?.url || '';
  try {
    const parsed = new URL(url);
    return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname);
  } catch {
    return browser.value?.title || url;
  }
});
const pageCheck = computed(() => source.state.checks.get(p.value.id));
const checking = computed(() => !!pageCheck.value?.loading);
// The page a check was started on in this view. The store drops answers when the page changes;
// this also catches an answer that outlives its page.
const checkedOn = ref<string | null>(null);
watch(
  () => p.value.id,
  () => (checkedOn.value = null),
);
const stale = computed(
  () => !!pageCheck.value?.data && checkedOn.value !== null && checkedOn.value !== pageKey.value,
);
const canCheck = computed(() => online.value && bound.value && !checking.value);
function checkPage() {
  if (!canCheck.value) return;
  checkedOn.value = pageKey.value;
  source.check(p.value.id);
}
const checkedAt = computed(() => {
  const at = new Date(pageCheck.value?.data?.checkedAt || '');
  return Number.isNaN(at.getTime())
    ? ''
    : at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
});
const result = computed(() => {
  if (!online.value)
    return {
      state: 'offline',
      icon: 'off',
      tone: 'dim',
      text:
        workspace.state.connection === 'connecting'
          ? 'Connecting to Piko…'
          : 'Piko is offline. Reconnect, then check.',
    };
  if (!bound.value)
    return {
      state: 'unbound',
      icon: 'unlink',
      tone: 'warn',
      text: 'No page bound. Bind your app’s tab, then check.',
    };
  if (checking.value)
    return { state: 'loading', icon: 'loading', tone: 'dim', text: 'Checking the bound page…' };
  const check = pageCheck.value?.data;
  if (!check)
    return { state: 'missing', icon: 'off', tone: 'dim', text: 'Not checked on this page yet.' };
  if (stale.value)
    return {
      state: 'stale',
      icon: 'refresh',
      tone: 'warn',
      text: 'The page changed since this check. Check again.',
    };
  if (check.state === 'connected')
    return {
      state: 'connected',
      icon: 'check',
      tone: 'accent',
      text: 'Source links verified on this page.',
    };
  if (check.state === 'missing')
    return {
      state: 'not-found',
      icon: 'unlink',
      tone: 'warn',
      text: inspectionOnly.value
        ? 'No source links on this page. Browser inspection still works.'
        : 'No source links on this page. Start with the command above, reload, check again.',
    };
  return {
    state: 'unavailable',
    icon: 'warning',
    tone: 'warn',
    text: 'Couldn’t check this page. Reload it and check again.',
  };
});
const detail = computed(() => {
  const state = result.value.state;
  if (state !== 'connected' && state !== 'not-found' && state !== 'unavailable') return '';
  return pageCheck.value?.data?.message || '';
});
const verified = computed(() => result.value.state === 'connected');
</script>

<template>
  <div class="sl">
    <SourceRunGuide :project="p" :linked="verified" />

    <div class="sl-block" role="group" :aria-label="'Page check · ' + p.name">
      <h4 class="sl-title">Page check</h4>
      <p v-if="bound && pageLabel" class="sl-page small">
        <span class="dim">page</span
        ><span class="sl-page-url" :title="browser?.url">{{ pageLabel }}</span>
      </p>
      <button
        type="button"
        class="button sl-check"
        :data-key="'check:' + p.id"
        :aria-disabled="!canCheck"
        @click="checkPage"
      >
        <PixelIcon :name="checking ? 'loading' : 'link'" />
        {{ checking ? 'Checking…' : pageCheck?.data ? 'Check again' : 'Check bound page' }}
      </button>
      <div class="sl-result" role="status" aria-live="polite" :data-state="result.state">
        <CheckLine :icon="result.icon" :tone="result.tone"
          ><span :class="result.tone === 'dim' ? 'muted' : 'hi'">{{ result.text }}</span
          ><span v-if="verified && checkedAt" class="muted">{{
            ' · ' + checkedAt
          }}</span></CheckLine
        >
        <p v-if="detail" class="sl-detail muted small">{{ detail }}</p>
      </div>
    </div>

    <div class="sl-block" role="group" :aria-label="'Advanced setup · ' + p.name">
      <h4 class="sl-title">Advanced · config and launchers</h4>
      <p class="muted small sl-note">
        {{
          inspectionOnly
            ? 'Optional. Reads Docker and dev scripts, not the page. Not needed for browser inspection.'
            : 'Optional. Reads Docker and dev scripts, not the page. Only the page check verifies.'
        }}
      </p>
      <div class="path-row">
        <span class="path" :title="p.path">{{ p.path }}</span
        ><button
          type="button"
          class="link"
          :data-key="'refresh:' + p.id"
          :disabled="entry.loading || busy"
          :aria-label="'Refresh config inspection for ' + p.name"
          @click="source.inspect(p.id)"
        >
          <PixelIcon :name="entry.loading ? 'loading' : 'refresh'" />{{
            entry.loading ? ' checking…' : ' refresh'
          }}
        </button>
      </div>
      <p v-if="entry.error" class="err inline-error" role="alert">{{ entry.error }}</p>
      <template v-if="!data">
        <p v-if="entry.loading" class="muted">
          <PixelIcon name="loading" /> reading Docker, dev scripts and adapter config…
        </p>
      </template>
      <div v-else-if="data.legacy" class="checks">
        <CheckLine icon="check" tone="accent"
          ><span class="hi">In-project source adapter installed</span
          ><span v-if="data.config" class="muted">{{ ' · ' + data.config }}</span></CheckLine
        >
        <CheckLine v-if="!verified" icon="next" tone="warn"
          ><span class="hi"
            >Restart this project’s dev server if source markers are missing, then run the page
            check.</span
          ></CheckLine
        >
        <CheckLine icon="off" tone="dim"
          ><span class="muted"
            >Managed by the older in-project adapter. Piko does not change it.</span
          ></CheckLine
        >
      </div>
      <p v-else-if="linking.state === 'browser-only'" class="muted small">{{ linking.message }}</p>
      <template v-else>
        <div class="checks">
          <CheckLine v-if="docker.unavailable" icon="off" tone="dim"
            ><span class="muted">{{
              'Docker unavailable · ' + docker.unavailable
            }}</span></CheckLine
          >
          <CheckLine v-else-if="containers.length" icon="check" tone="accent"
            ><span class="hi">Runs with Docker</span
            ><span class="muted">{{
              ' · ' + containers.map((c) => c.name).join(', ')
            }}</span></CheckLine
          >
          <CheckLine v-else icon="off" tone="dim"
            ><span class="muted">No running container has this project mounted.</span></CheckLine
          >
          <CheckLine v-if="linking.state === 'enabled'" icon="link" tone="accent"
            ><span class="hi">Source adapter attached</span
            ><span class="muted"> · not verified by itself</span></CheckLine
          >
          <CheckLine
            v-else-if="linking.state === 'not-configured'"
            :icon="inspectionOnly ? 'off' : 'unlink'"
            :tone="inspectionOnly ? 'dim' : 'warn'"
            ><span class="muted">Source linking not set up for this project.</span
            ><span v-if="inspectionOnly" class="muted">
              Not needed for browser inspection.</span
            ></CheckLine
          >
          <CheckLine v-else icon="warning" tone="warn"
            ><span class="hi">{{
              linking.message || `Source linking ${linking.state}.`
            }}</span></CheckLine
          >
          <CheckLine v-if="local.running" icon="link" tone="accent"
            ><span class="hi">{{ localLabel }}</span
            ><span class="muted"> · started, not verified by itself</span></CheckLine
          >
          <CheckLine v-else-if="local.exitCode != null" icon="off" tone="warn"
            ><span class="muted">{{
              `Last Piko dev command exited (code ${local.exitCode}).`
            }}</span></CheckLine
          >
          <CheckLine
            v-if="(linking.state === 'enabled' || local.running) && !verified"
            icon="next"
            tone="warn"
            ><span class="hi">Reload your app page, then run the page check above.</span></CheckLine
          >
        </div>
        <div class="runtime">
          <span class="muted small">Let Piko launch it instead (optional)</span>
          <RadioGroup v-model="mode" label="Runtime" :name="'mode:' + p.id" :options="RUNTIMES" />
        </div>
        <SourceDocker
          v-if="mode === 'docker'"
          :project="p"
          :containers="containers"
          :unavailable="docker.unavailable"
        />
        <SourceLocal
          v-else
          :project="p"
          :local="local"
          :scripts="data.scripts || []"
          :hint="data.terminal ?? undefined"
        />
      </template>
    </div>
  </div>
</template>

<style scoped>
.sl,
.sl-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.sl {
  gap: 14px;
}
.sl-block {
  gap: 8px;
  align-items: stretch;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}
.sl-title {
  margin: 0;
  font-size: inherit;
  font-weight: 400;
  color: var(--hi);
}
.sl-note,
.sl-detail {
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.sl-page {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.sl-page-url {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
}
.sl-check {
  align-self: flex-start;
  max-width: 100%;
}
.sl-check[aria-disabled='true'] {
  color: var(--dim);
  cursor: default;
}
.sl-check[aria-disabled='true']:hover {
  border-color: var(--border);
  color: var(--dim);
}
.sl-result {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sl-detail {
  padding-left: 22px;
}
.sl-block :deep(.primary),
.sl-block :deep(.button.danger) {
  align-self: flex-start;
}
</style>
