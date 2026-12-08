import {type BuilderAdapter,type Generation,type Message} from './contracts.js';

/**
 * Personal-safe default: no external model transport is bundled or invoked.
 * Callers handle this bounded failure by using the deterministic local planner.
 */
export class LocalBuilder implements BuilderAdapter {
  readonly id='local/disabled';
  async generate(messages:readonly Message[],seed:number):Promise<Generation>{
    void messages; void seed;
    throw new Error('external model provider is disabled in the personal build');
  }
}
