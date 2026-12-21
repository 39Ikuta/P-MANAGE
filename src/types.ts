export interface Project { id:string; name:string; key:string; notes:string; icon:string; color:string; theme_colors:string[]; theme_mode:string; theme_intensity:number; theme_grain:number; archived:boolean; sort_order:number; created_at:number }
export interface Lane { id:string; project_id:string; name:string; status:string; sort_order:number }
export interface Label { id:string; project_id:string; name:string; color:string; sort_order:number }
export interface Module { id:string; project_id:string; name:string; description:string; sort_order:number }
export interface Cycle { id:string; project_id:string; name:string; start_date:string; end_date:string; sort_order:number }
export interface Task { id:string; project_id:string; lane_id:string; number:number; title:string; notes:string; status:string; priority:string; due_date:string|null; kind:string; module_id:string|null; cycle_id:string|null; label_ids:string[]; sort_order:number; created_at:number; completed_at:number|null; archived_at:number|null }
export interface Change { actor?:string; task_id:string; at:number; field:string; old_value:string; new_value:string }
