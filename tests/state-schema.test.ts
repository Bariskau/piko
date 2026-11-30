import test from 'node:test';
import assert from 'node:assert/strict';
import { stateSchema } from '../server/state-schema.ts';

const previous = {
  settings:{ defaultProvider:'claude' }, projects:[{id:'p',name:'demo',path:'/tmp/demo'}],
  sessions:[{id:'s',provider:'claude',projectId:'p',status:'exited',createdAt:'yesterday',title:'Renamed',legacyField:'preserve'}],
};
test('reads the old project shape without losing unknown conversation fields', () => {
  const state = stateSchema.parse(previous);
  assert.equal(state.projects[0].kind,'project');
  assert.equal(state.sessions[0].legacyField,'preserve');
});
test('malformed persisted fields cannot become typed runtime values', () => {
  for (const fields of [{status:'unknown'},{provider:false},{title:123},{pikoSkillIds:[null]}])
    assert.equal(stateSchema.safeParse({...previous,sessions:[{...previous.sessions[0],...fields}]}).success,false);
});
