/** How often each of the topics is named in a text, as whole words, most often first. */
export function countTopics(
  text: string,
  topics: readonly string[],
): { topic: string; count: number }[] {
  return topics
    .map((topic) => {
      const words = topic
        .trim()
        .replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
        .replace(/\s+/g, '\\s+');
      const count =
        words === ''
          ? 0
          : [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, 'giu'))]
              .length;
      return { topic, count };
    })
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count);
}
