import { presentToolCall } from '@deepcode/core/dist/tools/presentation.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToolBody } from './ToolBody.js';
import { ToolCard } from './ToolCard.js';

describe('the card of a tool result', () => {
  it('is open at once, as plain text, with what the model got behind it', () => {
    const card = {
      title: 'Test <b>coverage</b>',
      status: 'warn' as const,
      rows: [{ label: 'lines', value: '91%', status: 'ok' as const }],
    };
    const presentation = presentToolCall('plugin__c__show', {});
    const page = renderToStaticMarkup(
      <ToolCard
        name="plugin__c__show"
        status={{ kind: 'ok', label: 'done' }}
        layout="card"
        body={<ToolBody presentation={presentation} card={card} resultText="for the model" />}
      />,
    );
    expect(page).toContain('Test &lt;b&gt;coverage&lt;/b&gt;');
    expect(page).toContain('aria-label="Not quite good"');
    expect(page).toContain('<th scope="row">lines</th><td>91% <span class="tc-card-mark ok"');
    expect(page).toContain('Show what the model got');
    expect(page).not.toContain('for the model');
  });
});
