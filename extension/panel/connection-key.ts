import type { InjectionKey } from 'vue';
import type { Api } from './api.ts';

export const openPanelApi: InjectionKey<() => Api> = Symbol('openPanelApi');
