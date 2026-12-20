import type { Task, Label, Module } from './types';
export function escapeHtml(text: unknown): string;
export function localDay(date?: Date): string;
export function matchesTask(task: Task & {key?:string}, query:string, labels?:Label[], modules?:Module[]):boolean;
export function dueState(task:Task,today?:string):string;
