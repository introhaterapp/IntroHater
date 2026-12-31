// Content collections (arm135). The changelog is the first
// collection: one markdown file per release entry in
// src/content/changelog, so a new entry is a new file and no
// edit to an existing entry can take the others with it. The
// page (src/pages/changelog.astro) renders the collection in
// `order` order, highest first, and the highest entry carries
// the New badge.
import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const changelog = defineCollection({
    loader: glob({ pattern: '**/*.md', base: './src/content/changelog' }),
    schema: z.object({
        // The entry's headline, after the date: "A lighter touch".
        title: z.string(),
        // The display date label: "December 30, 2026". The file
        // name is the entry's anchor id and repeats both, in the
        // established december-30-2026-a-lighter-touch shape.
        date: z.string(),
        // Display order: highest first. A new entry takes the
        // next number above the current top.
        order: z.number(),
    }),
});

export const collections = { changelog };
