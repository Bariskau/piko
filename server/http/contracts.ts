import type {ServerResponse} from 'node:http';
import {z} from 'zod';
import type {Store} from '../store.ts';
import type {Skills} from '../skills.ts';
import type {Sessions} from '../sessions.ts';
import type {BrowserBridge} from '../browser.ts';
import type {SourceManager} from '../source/source-manager.ts';
import type {FileDrags} from '../file-paths.ts';
import type {FileWorkspaces} from '../file-workspaces.ts';
import type {pick} from '../picker.ts';
export interface ApiContext {
  store:Store; skills:Skills; sessions:Sessions; browser:BrowserBridge; source:SourceManager;
  fileDrags:FileDrags; workspaces:FileWorkspaces;storage:string;pick:typeof pick;pickFiles:typeof pick;
  assertPanelTab:(id:string,tabId?:number|null)=>void;
  projectsChanged:()=>void;
  bootstrap:()=>Promise<unknown>;invalidateProviders:()=>void;close:()=>Promise<void>;onShutdown?:()=>void;
}
export type Handler=(body:unknown,response:ServerResponse)=>Promise<void>;
export const id=z.string();
export const tabId=z.number().int();
export const dimensions={cols:z.number().optional(),rows:z.number().optional(),tabId:tabId.nullish()};
export function route<S extends z.ZodType>(schema:S,handler:(data:z.output<S>,response:ServerResponse)=>Promise<void>):Handler {
  return (body,response)=>handler(schema.parse(body),response);
}
