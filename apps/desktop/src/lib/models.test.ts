import { afterEach, describe, expect, it } from 'vitest';

import { effortOptions, modelOptions, needsKey } from './choices.js';
import { models, needsDeepSeekKey, settingsChanged } from './models.js';

afterEach(() => settingsChanged({}));

const settings = {
  provider: 'ollama',
  providers: {
    ollama: { name: 'Ollama', baseURL: 'http://localhost:11434/v1', models: ['qwen3-coder'] },
    lab: { baseURL: 'https://lab.invalid/v1', models: [{ id: 'big', contextWindow: 200_000 }] },
  },
};

describe('the models of the user', () => {
  it('are offered with those DeepCode knows', () => {
    expect(models().contextWindow('big')).toBe(32_000);
    settingsChanged(settings);
    expect(models().contextWindow('big')).toBe(200_000);
    expect(models().defaultModel).toBe('qwen3-coder');
    const options = modelOptions({ hasKey: true, providers: [] });
    const of = (id: string) => options.find(({ value }) => value === id)?.description;
    expect(of('deepseek-chat')).toBe('deepseek · Answers at once');
    expect(of('qwen3-coder')).toBe('Ollama');
    expect(of('big')).toBe('lab · No stored key (Settings → Models)');
    expect(effortOptions('big').at(-1)?.meta).toBe('8.2k');
  });

  it.each([
    [{}, true],
    [{ model: 'deepseek-reasoner', providers: settings.providers }, true],
    [settings, false],
    [{ ...settings, provider: undefined, model: 'big' }, false],
    [{ provider: 'kimi' }, false],
    [{ apiKeyHelper: 'print-key' }, false],
    [{ provider: 'gone' }, true],
    [{ ...settings, providers: [] }, true],
  ])('ask for no DeepSeek key when it is not needed: %j', (chosen, needed) => {
    expect(needsDeepSeekKey(chosen)).toBe(needed);
  });

  it('need a key unless they are on this computer', () => {
    settingsChanged(settings);
    expect(['kimi', 'lab', 'ollama'].map(needsKey)).toEqual([true, true, false]);
  });

  it.each([{ provider: 'gone' }, { providers: { lab: null } }, { providers: [] }])(
    'are left out when the settings are wrong: %j',
    (wrong) => {
      settingsChanged(settings);
      settingsChanged(wrong);
      expect(models().providers).toEqual(['deepseek', 'kimi', 'glm']);
      expect(models().defaultModel).toBe('deepseek-chat');
    },
  );
});
