import { dueState } from './domain.mjs';
import type { Task } from './types';

export const projectPages = [
  ['overview', 'Overview', 'chart-no-axes-combined'],
  ['work', 'Work items', 'columns-3'],
  ['triage', 'Triage', 'inbox'],
  ['people', 'People', 'users-round'],
  ['modules', 'Modules', 'box'],
  ['labels', 'Labels', 'tags'],
  ['cycles', 'Cycles', 'repeat-2'],
  ['archive', 'Archive', 'archive'],
] as const;

export type ProjectPage = typeof projectPages[number][0];

export function pageTitle(id:ProjectPage){
  return projectPages.find(([key])=>key===id)![1];
}

export function workMetrics(items:Task[]){
  return [
    ['Total work items',items.length,'layers'],
    ['In progress',items.filter(t=>t.status==='doing').length,'circle-dot'],
    ['Completed',items.filter(t=>t.status==='done').length,'circle-check'],
    ['Overdue',items.filter(t=>dueState(t)).length,'calendar-clock'],
  ] as const;
}
