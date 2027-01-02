# The AI file

Settings > What the AI learned > "Save the file" writes what the AI learned in one JSON file,
so you can take it to another SAM or another program. "Bring one in" reads the same file.

| Field          | What it holds                                                                    |
| -------------- | -------------------------------------------------------------------------------- |
| `format`       | Always `"sam-ai-lessons"`                                                        |
| `version`      | `1`. A later version only adds fields                                            |
| `lessons`      | Rules a person said yes to, one sentence each (at most 300 characters)           |
| `skills`       | Ways of doing a job: `name`, `useWhen`, `instructions`                           |
| `facts`        | Things the AI remembers about the business (at most 200 characters each)         |
| `writingStyle` | How the business writes, or `null`                                               |
| `examples`     | `question` and `answer` pairs. Empty unless the owner asked for them to go along |

Examples hold no names, numbers, email addresses or links: these are replaced by `[name]`,
`[number]`, `[email]` and `[link]`. Bringing a file in never replaces or deletes anything.
