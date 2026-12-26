/**
 * The script pane registers a live "comment on the current selection" action here so the global C key (App) can
 * prefer it over the playhead comment. Returns true when a valid script selection was turned into a comment.
 */
type Action = () => boolean;
let action: Action | null = null;

export function registerSelectionComment(fn: Action): () => void {
  action = fn;
  return () => { if (action === fn) action = null; };
}

export function commentOnScriptSelection(): boolean {
  return action ? action() : false;
}
