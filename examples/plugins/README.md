# Example plugins

| Folder                           | Shows                                                                    |
| -------------------------------- | ------------------------------------------------------------------------ |
| [`release-notes`](release-notes) | A skill and a command: text only, no program.                            |
| [`csv-tools`](csv-tools)         | A tool with a program of its own, which may read files and nothing else. |
| [`coverage-card`](coverage-card) | A tool that shows people a card in the conversation.                     |

Try one without installing it:

```bash
deepcode plugins test ./examples/plugins/csv-tools
deepcode plugins test ./examples/plugins/csv-tools csv_summary '{"file":"data.csv"}'
```

`deepcode plugins new <folder>` starts one of your own. How it all works: [docs/plugins.md](../../docs/plugins.md).
