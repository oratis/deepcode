// What a plugin does, read from its files, and the question whether to install it.

import type { JSX } from 'react';
import type { PluginAbility, PluginsInspectResult, PluginWarning } from '@deepcode/protocol';
import { t, type Phrase } from '../lib/i18n.js';
import { ActionForm } from './ActionForm.js';
import './plugins.css';

const ABILITIES: Record<PluginAbility['kind'], Phrase> = {
  program: 'Runs its own program, without direct access to your files and the network',
  request: 'The program can ask to: {value}',
  tool: 'Gives the model the tool {value}, run by its program',
  hook: 'Runs on {value}',
  server: 'Starts or contacts a tool server, outside the sandbox: {value}',
  skill: 'Adds the skill {value}',
  agent: 'Adds the agent {value}',
  command: 'Adds the command {value}',
};
const REQUESTS: Record<string, Phrase> = {
  read: 'The program can ask to read files',
  write: 'The program can ask to change files',
  run: 'The program can ask to run commands',
  fetch: 'The program can ask to fetch web pages',
};
const WARNINGS: Record<PluginWarning['kind'], Phrase> = {
  changed: 'The installed files are not the ones you approved. They will be replaced.',
  unapproved: 'There are files under this name that nobody approved. They will be replaced.',
  here: 'These are the files under this name as they are now. Nobody approved them yet.',
  older: 'This is older than the installed version {value}.',
  different: 'Its files differ from the installed ones, although both are {value}.',
  elsewhere: 'The installed version came from {value}.',
};

export function Abilities({
  of,
  sign = '•',
}: {
  of: PluginAbility[];
  sign?: '•' | '+' | '−';
}): JSX.Element {
  return (
    <ul className="plugin-abilities">
      {of.map(({ kind, value }, index) => (
        <li key={index} className={kind === 'server' ? 'warn' : undefined}>
          <span aria-hidden="true">{sign}</span>
          {t((kind === 'request' && REQUESTS[value]) || ABILITIES[kind], { value })}
        </li>
      ))}
    </ul>
  );
}

export function PluginReview({
  found,
  onInstall,
  onClose,
}: {
  found: PluginsInspectResult;
  onInstall: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { name, version, installed, added, removed, abilities, warnings } = found;
  return (
    <ActionForm
      label={t(installed ? 'Update {name}?' : 'Install {name}?', { name })}
      submit={t(installed ? 'Update' : 'Install')}
      working={t('Installing…')}
      disabled={false}
      action={onInstall}
      onClose={onClose}
      takesFocus
    >
      <div className="plugin-review">
        <h3>
          {name} {installed && `${installed.version} → `}
          {version}
        </h3>
        {found.description && <p>{found.description}</p>}
        <dl>
          <dt>{t('From')}</dt>
          <dd>{found.source}</dd>
          {found.author && (
            <>
              <dt>{t('By, as it says itself')}</dt>
              <dd>{found.author}</dd>
            </>
          )}
        </dl>
        {warnings.map(({ kind, value = '', text }) => (
          <p key={kind} className="warn" role="note">
            {kind in WARNINGS ? t(WARNINGS[kind], { value }) : text}
          </p>
        ))}
        {abilities.length === 0 && <p>{t('It adds nothing that DeepCode would load.')}</p>}
        {installed ? (
          <>
            {added.length + removed.length === 0 && (
              <p>{t('It can do the same as the installed version.')}</p>
            )}
            {added.length > 0 && (
              <section>
                <h4>{t('New since the installed version')}</h4>
                <Abilities of={added} sign="+" />
              </section>
            )}
            {removed.length > 0 && (
              <section>
                <h4>{t('No longer in it')}</h4>
                <Abilities of={removed} sign="−" />
              </section>
            )}
            {abilities.length > 0 && (
              <details>
                <summary>{t('Everything it does ({count})', { count: abilities.length })}</summary>
                <Abilities of={abilities} />
              </details>
            )}
          </>
        ) : (
          abilities.length > 0 && (
            <section>
              <h4>{t('What it does')}</h4>
              <Abilities of={abilities} />
            </section>
          )
        )}
        <p className="muted">
          {t(
            'DeepCode read this from its files. Nothing of it has run yet, and nobody has checked it for you.',
          )}
        </p>
      </div>
    </ActionForm>
  );
}
