import { describe, expect, it } from 'vitest';
import { modelChildEnv, modelChildEnvAllowlist } from '../../apps/builder/src/command-provider.js';

describe('model transport environment', () => {
  it('drops personal database credentials, backup keys and setup passwords', () => {
    const source = {
      PATH: '/usr/bin',
      HOME: '/Users/synthetic',
      LANG: 'en_US.UTF-8',
      LIFE_OS_PERSONAL_DATABASE: 'postgres://health_personal_runtime:secret@127.0.0.1:5432/postgres',
      LIFE_OS_PERSONAL_BACKUP_KEY: 'do-not-leak',
      LIFE_OS_PERSONAL_PASSWORD: 'do-not-leak',
      LIFE_OS_PERSONAL_CONFIG: '/Users/synthetic/.life-os/personal-runtime.json',
      HEALTH_SESSION: 'cookie-value',
      AWS_SECRET_ACCESS_KEY: 'do-not-leak',
      PROVIDER_API_TOKEN: 'do-not-leak'
    };
    const env = modelChildEnv(source);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/Users/synthetic');
    expect(env.LANG).toBe('en_US.UTF-8');
    for (const forbidden of [
      'LIFE_OS_PERSONAL_DATABASE',
      'LIFE_OS_PERSONAL_BACKUP_KEY',
      'LIFE_OS_PERSONAL_PASSWORD',
      'LIFE_OS_PERSONAL_CONFIG',
      'HEALTH_SESSION',
      'AWS_SECRET_ACCESS_KEY',
      'PROVIDER_API_TOKEN'
    ]) {
      expect(env).not.toHaveProperty(forbidden);
    }
  });

  it('keeps only allowlisted keys', () => {
    const env = modelChildEnv({ PATH: '/bin', UNRELATED: 'x' });
    for (const key of Object.keys(env)) {
      expect(modelChildEnvAllowlist).toContain(key);
    }
  });
});
