// About screen — design-aligned per docs/VISUAL_DESIGN.html.
// Brand mark + version + diagnostics + docs links.

import { t, type Phrase } from '../lib/i18n.js';
import { useEffect, useState, type JSX } from 'react';
import type { ConfigDiagnosticsResult } from '@deepcode/protocol';
import { BrandMark } from '../components/BrandMark.js';
import { Card, Row, Screen, SectionTitle } from '../components/Screen.js';
import { loadProjectPath } from '../lib/project.js';
import { openUrl } from '../lib/tauri-api.js';

const TRUST: Record<ConfigDiagnosticsResult['trustStatus'], Phrase> = {
  trusted: 'trusted',
  'plan-only': 'plan mode only',
  untrusted: 'untrusted',
};

interface Diag {
  version: string;
  hasCreds: boolean;
  baseURL?: string;
  projectPath?: string;
  config?: ConfigDiagnosticsResult;
  configError?: string;
}

export function AboutScreen(): JSX.Element {
  const [diag, setDiag] = useState<Diag | null>(null);

  useEffect(() => {
    void (async () => {
      const [version, creds, projectPath] = await Promise.all([
        window.deepcode.version(),
        window.deepcode.creds.load(),
        loadProjectPath(),
      ]);
      let config: ConfigDiagnosticsResult | undefined;
      let configError: string | undefined;
      if (projectPath) {
        try {
          config = await window.deepcode.settings.diagnostics({ cwd: projectPath });
        } catch (error) {
          configError = (error as Error).message ?? String(error);
        }
      }
      setDiag({
        version,
        hasCreds: creds.hasKey,
        baseURL: creds.baseURL,
        projectPath,
        config,
        configError,
      });
    })();
  }, []);

  if (diag === null) {
    return (
      <Screen title={t('About')}>
        <div style={{ padding: 20, color: 'var(--text-2)' }}>{t('Loading…')}</div>
      </Screen>
    );
  }

  return (
    <Screen title={t('About')}>
      <div style={{ maxWidth: 720, margin: '0 auto' }}>
        {/* Brand block */}
        <div
          style={{
            textAlign: 'center',
            padding: '32px 0 24px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
            <BrandMark size="lg" />
          </div>
          <h1
            style={{
              fontSize: 32,
              fontWeight: 800,
              letterSpacing: -1,
              margin: '0 0 8px',
              background: 'linear-gradient(180deg, var(--text-0) 0%, var(--brand) 140%)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
              backgroundClip: 'text',
              color: 'transparent',
            }}
          >
            DeepCode
          </h1>
          <p style={{ color: 'var(--text-2)', fontSize: 14, margin: 0 }}>
            {t('DeepSeek-powered AI coding agent · Claude Code parity')}
          </p>
          <p style={{ color: 'var(--text-3)', fontSize: 12, marginTop: 6 }}>v{diag.version}</p>
        </div>

        {/* Diagnostics */}
        <Card title={t('Diagnostics')}>
          <SectionTitle>{t('Status')}</SectionTitle>
          <Row label={t('DeepSeek API')}>
            {diag.hasCreds ? (
              <span style={{ color: 'var(--accent)' }}>{t('✓ configured')}</span>
            ) : (
              <span style={{ color: 'var(--error)' }}>{t('✗ not configured')}</span>
            )}
          </Row>
          <Row label={t('Project folder')}>
            {diag.projectPath ? (
              <code style={{ background: 'transparent' }}>{diag.projectPath}</code>
            ) : (
              <span style={{ color: 'var(--warn)' }}>{t('none picked')}</span>
            )}
          </Row>
          <Row label={t('Base URL')}>
            <code style={{ background: 'transparent' }}>
              {diag.baseURL ?? 'https://api.deepseek.com/v1'}
            </code>
          </Row>
          <Row label={t('Project trust')}>
            {diag.config ? (
              <span
                style={{
                  color: diag.config.trustStatus === 'trusted' ? 'var(--accent)' : 'var(--warn)',
                }}
              >
                {t(TRUST[diag.config.trustStatus])}
              </span>
            ) : (
              <span style={{ color: diag.configError ? 'var(--error)' : 'var(--text-3)' }}>
                {diag.configError ?? t('choose a project to inspect')}
              </span>
            )}
          </Row>
          {diag.config && (
            <>
              <Row label={t('Configuration layers')}>
                {t('{layers} loaded · {keys} effective keys', {
                  layers: diag.config.layers.filter((layer) => layer.present).length,
                  keys: Object.keys(diag.config.provenance).length,
                })}
              </Row>
              <Row label={t('Trust-gated fields')}>
                {diag.config.gated.length ? diag.config.gated.join(', ') : t('none')}
              </Row>
              <Row label={t('Configuration issues')}>
                <span
                  style={{ color: diag.config.issues.length ? 'var(--warn)' : 'var(--accent)' }}
                >
                  {diag.config.issues.length}
                </span>
              </Row>
            </>
          )}

          <SectionTitle>{t('Paths')}</SectionTitle>
          <Row label={t('Credentials')} hint={t('0600 perms — never readable by other users')}>
            <code style={{ background: 'transparent' }}>~/.deepcode/credentials.json</code>
          </Row>
          <Row label={t('Settings')}>
            <code style={{ background: 'transparent' }}>~/.deepcode/settings.json</code>
          </Row>
          <Row label={t('Sessions')}>
            <code style={{ background: 'transparent' }}>~/.deepcode/sessions/</code>
          </Row>
          <Row label={t('Keybindings')}>
            <code style={{ background: 'transparent' }}>~/.deepcode/keybindings.json</code>
          </Row>
        </Card>

        {/* Links */}
        <Card title={t('Documentation & community')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {[
              ['github.com/oratis/deepcode', 'https://github.com/oratis/deepcode'],
              [
                t('Security model'),
                'https://github.com/oratis/deepcode/blob/main/docs/security-model.md',
              ],
              [
                t('Behavior parity vs Claude Code'),
                'https://github.com/oratis/deepcode/blob/main/docs/BEHAVIOR_PARITY.md',
              ],
              ['CHANGELOG', 'https://github.com/oratis/deepcode/blob/main/CHANGELOG.md'],
            ].map(([label, href]) => (
              <a
                key={href}
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  void openUrl(href!);
                }}
                style={{
                  color: 'var(--brand-ink)',
                  fontSize: 13,
                  padding: '6px 0',
                }}
              >
                {label} →
              </a>
            ))}
          </div>
        </Card>
      </div>
    </Screen>
  );
}
