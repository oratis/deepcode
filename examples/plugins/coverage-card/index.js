/** @type {import('@oratis/deepcode/plugin').Plugin} */
export default {
  tools: {
    async show_coverage({ file = 'coverage/coverage-summary.json', goal = 80 }, { read }) {
      const { total } = JSON.parse(await read(file));
      const rows = ['lines', 'statements', 'functions', 'branches']
        .filter((kind) => Number.isFinite(total?.[kind]?.pct))
        .map((kind) => {
          const { pct, covered, total: all } = total[kind];
          const status = pct >= goal ? 'ok' : pct >= goal / 2 ? 'warn' : 'bad';
          return { label: kind, value: `${pct}% (${covered} of ${all})`, status };
        });
      if (rows.length === 0) throw new Error(`There is no coverage in ${file}`);
      const good = rows.every(({ status }) => status === 'ok');
      return {
        // For the model, in full: it does not see the card.
        content: rows.map(({ label, value }) => `${label}: ${value}`).join('\n'),
        card: { title: 'Test coverage', status: good ? 'ok' : 'warn', rows },
      };
    },
  },
};
