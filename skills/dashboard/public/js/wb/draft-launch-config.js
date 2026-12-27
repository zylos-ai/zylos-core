import { runtimeName } from './plain-text.js';
import { visibleEffort } from '../runtime-ui.js';

const text = value => typeof value === 'string' && value.trim() !== '';

/**
 * An engine's global model and effort from its runtime options; both null while the options are not read.
 */
export function defaultPair(options, t = key => key) {
  const editor = options?.session_model;
  if (editor?.current?.id) return { model: editor.label ? t(editor.label) : editor.current.id, effort: null };
  const current = text(options?.current_model) ? options.current_model.trim() : null;
  return current ? { model: options.models?.find(item => item.id === current)?.display_name ?? current, effort: options.current_effort ?? null }
    : { model: null, effort: null };
}

/**
 * "Global default: Claude · Opus · effort high" before anything is chosen, "Codex · GPT-5 · effort low" once it is.
 * An engine chosen alone shows that engine's global model and effort. `meta` holds the runtime options already read
 * per engine; a value not read yet is left out instead of guessed.
 */
export function launchConfigText(launchConfig, { defaultRuntime, meta = {} } = {}, t = key => key) {
  const runtime = launchConfig?.runtime ?? defaultRuntime;
  if (!runtime) return t('chat.launch.loading');
  const options = meta[runtime];
  const editor = options?.session_model;
  let model, effort;
  if (launchConfig?.model != null) {
    const custom = typeof launchConfig.model === 'object';
    model = custom ? (launchConfig.model.id === editor?.id && editor?.label ? t(editor.label) : launchConfig.model.id)
      : options?.models?.find(item => item.id === launchConfig.model)?.display_name ?? launchConfig.model;
    effort = custom ? null : launchConfig.effort;
  } else ({ model, effort } = defaultPair(options, t));
  const shown = visibleEffort(effort);
  const config = [runtimeName(runtime), model, shown ? t('wb.term.effort') + ' ' + shown : null].filter(Boolean).join(' · ');
  return launchConfig ? config : t('chat.launch.followGlobal', { config });
}
