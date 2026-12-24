import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_CONFIG,
  DEFAULT_CONTEXT_DIR,
  DEFAULT_OPENINGS,
  DEFAULT_PROMPT_TEMPLATE,
  SUPPORTED_LOCALES,
  composeHandoffPayload,
  defaultOpeningForLocale,
  expandDirPlaceholder,
  extractAssistantMarkdown,
  extractContextFiles,
  formatFileMentionPath,
  hasUserOverride,
  normalizeContextDir,
  parseMarkdownFileDestination,
  resolveOpeningText,
  resolvePromptText,
  scanMarkdownLinkDestinations,
  validateContextDir,
} from '../dist/core/index.js'

test('validateContextDir accepts relative, POSIX absolute, and Windows drive paths', () => {
  assert.deepEqual(validateContextDir('tasks'), { ok: true, normalized: 'tasks' })
  assert.deepEqual(validateContextDir('  ./tasks/records/  '), { ok: true, normalized: 'tasks/records' })
  assert.deepEqual(validateContextDir('/Users/demo/notes/'), { ok: true, normalized: '/Users/demo/notes' })
  assert.deepEqual(validateContextDir('C:\\work\\context dir\\'), { ok: true, normalized: 'C:/work/context dir' })
  assert.deepEqual(validateContextDir('docs//active/./notes'), { ok: true, normalized: 'docs/active/notes' })
})

test('validateContextDir rejects empty, root, traversal, and control/quote paths', () => {
  assert.deepEqual(validateContextDir('   '), { ok: false, reason: 'empty' })
  assert.deepEqual(validateContextDir('/'), { ok: false, reason: 'root' })
  assert.deepEqual(validateContextDir('.'), { ok: false, reason: 'root' })
  assert.deepEqual(validateContextDir('./'), { ok: false, reason: 'root' })
  assert.deepEqual(validateContextDir('C:/'), { ok: false, reason: 'root' })
  assert.deepEqual(validateContextDir('//server/share/tasks'), { ok: false, reason: 'root' })
  assert.deepEqual(validateContextDir('../tasks'), { ok: false, reason: 'traversal' })
  assert.deepEqual(validateContextDir('tasks/../secrets'), { ok: false, reason: 'traversal' })
  assert.deepEqual(validateContextDir('tasks/"bad"'), { ok: false, reason: 'control-or-quote' })
  assert.deepEqual(validateContextDir('tasks\nnotes'), { ok: false, reason: 'control-or-quote' })
})

test('normalizeContextDir, expandDirPlaceholder, and resolvePromptText', () => {
  assert.equal(normalizeContextDir(undefined), DEFAULT_CONTEXT_DIR)
  assert.equal(normalizeContextDir('../outside'), DEFAULT_CONTEXT_DIR)
  assert.equal(normalizeContextDir('./work/tasks/'), 'work/tasks')
  assert.equal(
    expandDirPlaceholder('Store notes in {{dir}}/ and keep {{other}} literal ({{dir}}).', 'records'),
    'Store notes in records/ and keep {{other}} literal (records).',
  )
  const defaultRendered = resolvePromptText({})
  assert.ok(defaultRendered.includes('tasks/'))
  assert.ok(!defaultRendered.includes('{{dir}}'))
  assert.equal(DEFAULT_CONFIG.promptTemplate, DEFAULT_PROMPT_TEMPLATE)
  assert.equal(resolvePromptText({ contextDir: 'tasks', promptTemplate: '  \n ' }), '')
})

test('defaultOpeningForLocale, hasUserOverride, and resolveOpeningText', () => {
  assert.equal(SUPPORTED_LOCALES.length, 8)
  for (const lang of SUPPORTED_LOCALES) {
    assert.ok(DEFAULT_OPENINGS[lang].length > 0)
    assert.equal(defaultOpeningForLocale(lang), DEFAULT_OPENINGS[lang])
  }
  assert.equal(defaultOpeningForLocale('zh-CN'), DEFAULT_OPENINGS.zh)
  assert.equal(defaultOpeningForLocale('fr_FR'), DEFAULT_OPENINGS.fr)
  assert.equal(defaultOpeningForLocale('unknown-xx'), DEFAULT_OPENINGS.en)

  assert.equal(hasUserOverride(undefined, 'openingTemplate'), false)
  assert.equal(hasUserOverride({}, 'openingTemplate'), false)
  assert.equal(hasUserOverride({ openingTemplate: '' }, 'openingTemplate'), true)
  assert.equal(
    resolveOpeningText({
      contextDir: 'notes',
      configuredOpening: '',
      hasOpeningOverride: false,
      localizedDefaultOpening: 'Read files in {{dir}}/.',
    }),
    'Read files in notes/.',
  )
  assert.equal(
    resolveOpeningText({
      contextDir: 'notes',
      configuredOpening: '',
      hasOpeningOverride: true,
      localizedDefaultOpening: 'Read files in {{dir}}/.',
    }),
    '',
  )
})

test('extractAssistantMarkdown and scanMarkdownLinkDestinations handle markdown forms and skip code/images', () => {
  assert.equal(
    extractAssistantMarkdown([
      { kind: 'reasoning', text: 'internal' },
      { kind: 'text', text: 'First.' },
      { kind: 'text', text: '' },
      { kind: 'text', text: 'Second.' },
    ]),
    'First.\n\nSecond.',
  )
  const md = [
    'See [readme](tasks/a/README.md "title"), [spaced](<tasks/my task/notes.md>),',
    'and [ref link][plan], plus [collapsed][] and [shortcut].',
    'Skip `inline [code](tasks/ignored-inline.md)` and ![img](tasks/ignored.png).',
    'Nested [![thumb](tasks/thumb.png)](tasks/wrapped.md).',
    '```md',
    '[fenced](tasks/ignored-fence.md)',
    '```',
    '~~~',
    '[tilde](tasks/ignored-tilde.md)',
    '~~~',
    '',
    '[plan]: <tasks/a/plan.md>',
    '[collapsed]: tasks/a/collapsed.md',
    '[shortcut]: tasks/a/shortcut.md',
  ].join('\n')

  assert.deepEqual(scanMarkdownLinkDestinations(md), [
    'tasks/a/README.md',
    'tasks/my task/notes.md',
    'tasks/a/plan.md',
    'tasks/a/collapsed.md',
    'tasks/a/shortcut.md',
    'tasks/wrapped.md',
  ])
})

test('parseMarkdownFileDestination and extractContextFiles enforce boundaries and compose handoff', () => {
  assert.equal(parseMarkdownFileDestination('tasks/a.md#L12-L30'), 'tasks/a.md')
  assert.equal(parseMarkdownFileDestination('tasks/a.md:42:5'), 'tasks/a.md')
  assert.equal(parseMarkdownFileDestination('tasks/my%20note.md:10'), 'tasks/my note.md')
  assert.equal(parseMarkdownFileDestination('file:///Users/demo/tasks/a%20b.md#L3'), '/Users/demo/tasks/a b.md')
  assert.equal(parseMarkdownFileDestination('file:///C:/work/tasks/a.md'), 'C:/work/tasks/a.md')
  assert.equal(parseMarkdownFileDestination('https://example.com/tasks/a.md'), undefined)
  assert.equal(parseMarkdownFileDestination('dsh-session:abc'), undefined)
  assert.equal(parseMarkdownFileDestination('tasks/dir/'), undefined)
  assert.equal(parseMarkdownFileDestination('tasks/%E0%A4%A.md'), undefined)
  assert.equal(formatFileMentionPath('/tmp/bad"quote.md'), undefined)

  const md = [
    '- [Task A](</repo/tasks/2026-12-24-alpha/README.md#L10-L20>)',
    '- [Duplicate A](tasks/2026-12-24-alpha/README.md:5)',
    '- [Task B](tasks/2026-12-24-beta/README.md)',
    '- [Spaced](<tasks/my folder/plan notes.md>)',
    '- [Dir](tasks/2026-12-24-alpha/)',
    '- [Sibling](tasks-old/README.md)',
    '- [Archive](archive/tasks/2026-12-24-alpha/README.md)',
    '- [Escape](tasks/../README.md)',
  ].join('\n')

  const files = extractContextFiles({ markdown: md, contextDir: 'tasks', cwd: '/repo' })
  assert.deepEqual(files, [
    {
      path: '/repo/tasks/2026-12-24-alpha/README.md',
      subpath: '2026-12-24-alpha/README.md',
      label: '2026-12-24-alpha/README.md',
      mention: '@/repo/tasks/2026-12-24-alpha/README.md',
    },
    {
      path: '/repo/tasks/2026-12-24-beta/README.md',
      subpath: '2026-12-24-beta/README.md',
      label: '2026-12-24-beta/README.md',
      mention: '@/repo/tasks/2026-12-24-beta/README.md',
    },
    {
      path: '/repo/tasks/my folder/plan notes.md',
      subpath: 'my folder/plan notes.md',
      label: 'plan notes.md',
      mention: '@"/repo/tasks/my folder/plan notes.md"',
    },
  ])

  const handoff = composeHandoffPayload({ files, contextDir: 'tasks', locale: 'zh' })
  assert.equal(
    handoff.promptText,
    `@/repo/tasks/2026-12-24-alpha/README.md @/repo/tasks/2026-12-24-beta/README.md @"/repo/tasks/my folder/plan notes.md"\n\n${DEFAULT_OPENINGS.zh}`,
  )
  const emptyOpening = composeHandoffPayload({ files, contextDir: 'tasks', openingTemplate: '' })
  assert.equal(emptyOpening.promptText, '@/repo/tasks/2026-12-24-alpha/README.md @/repo/tasks/2026-12-24-beta/README.md @"/repo/tasks/my folder/plan notes.md"')
  assert.equal(composeHandoffPayload({ files: [] }).promptText, '')
})
