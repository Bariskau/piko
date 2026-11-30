<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import PixelIcon from '../controls/PixelIcon.vue';

const { session, workspace } = usePiko();
const status = computed(() => session.state.termStatus);
const line = computed(() => {
  const st = status.value;
  if (!st || st.status === 'live') return null;
  if (st.status === 'connecting')
    return { cls: 'muted', icon: 'loading', text: 'connecting to terminal…' };
  if (st.status === 'replaying')
    return { cls: 'muted', icon: 'loading', text: 'restoring screen…' };
  if (st.status === 'starting') return { cls: 'muted', icon: 'loading', text: st.message };
  if (st.status === 'disconnected')
    return {
      cls: 'warn',
      icon: 'warning',
      text: 'connection lost · reconnecting. The CLI keeps running.',
    };
  if (st.status === 'exited')
    return {
      cls: 'muted',
      icon: 'stop',
      text: 'CLI exited' + (Number.isInteger(st.exitCode) ? ` (code ${st.exitCode})` : '') + '.',
    };
  if (st.status === 'error') return { cls: 'err', icon: 'error', text: st.message };
  return { cls: 'muted', text: st.status };
});
const current = computed(() =>
  ['exited', 'error'].includes(status.value?.status ?? '') ? session.session.value : null,
);
const resumable = computed(() => current.value?.canResume !== false);
// Resuming here would be refused as well: the conversation stays with its own Chrome tab.
const otherTab = computed(() => status.value?.code === 'other-tab');
</script>

<template>
  <div
    id="term-status"
    class="term-status"
    :class="{ 'is-passive': !current }"
    role="status"
    :hidden="!line"
  >
    <template v-if="line">
      <span :class="line.cls"
        ><PixelIcon v-if="line.icon" :name="line.icon" />{{
          (line.icon ? ' ' : '') + line.text
        }}</span
      ><span v-if="current" class="term-actions"
        ><button v-if="otherTab && session.browserIssue.value?.canReconnect" type="button" class="link" @click="session.reconnectSession()">Continue here</button>
        <button v-if="otherTab" type="button" class="link-muted" @click="session.closeSession()">Close terminal</button>
        <button
          v-if="!otherTab"
          type="button"
          class="link"
          :disabled="!resumable"
          :title="
            resumable
              ? 'Reopen this exact conversation'
              : current.resumeUnavailableReason || 'This conversation cannot be resumed.'
          "
          @click="session.resumeSession({ ...current, status: 'exited' })"
        >
          resume</button
        ><button
          type="button"
          class="link"
          :title="`Start a new ${workspace.providerLabel(current.provider)} session in this project`"
          @click="
            session.startSession({ provider: current.provider, projectId: current.projectId })
          "
        >
          new</button
        ><button type="button" class="link-muted" @click="session.leaveSession()">
          home
        </button></span
      >
    </template>
  </div>
</template>
