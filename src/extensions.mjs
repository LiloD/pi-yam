import { watchExtensionArgs } from './watch.mjs';
import { webSearchExtensionArgs } from './web-search.mjs';

export function yamExtensionArgs() {
  return [...watchExtensionArgs(), ...webSearchExtensionArgs()];
}
