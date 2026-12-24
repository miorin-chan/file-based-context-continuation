import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_CONFIG,
  DEFAULT_CONTEXT_DIR,
  DEFAULT_OPENINGS,
  DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE,
  DEFAULT_PROMPT_TEMPLATE,
  PLACEHOLDER_LIMITS,
  SUPPORTED_LOCALES,
  builtinPromptTemplate,
  composeHandoffPayload,
  defaultOpeningForLocale,
  evaluatePlaceholderContent,
  expandDirPlaceholder,
  extractAssistantMarkdown,
  extractContextTargets,
  extractRecordReadmeMeta,
  formatContextMention,
  formatLocalDate,
  hasUserOverride,
  matchContextTargets,
  normalizeContextDir,
  parseMarkdownPathTarget,
  parseRecordName,
  promoteRecordReadmeStatus,
  renderDefaultRecordTemplate,
  renderRecordTemplate,
  resolveOpeningText,
  resolvePromptText,
  scanMarkdownLinkDestinations,
  validateContextDir,
  validateRecordDate,
  validateRecordSlug,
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
  assert.equal(DEFAULT_CONFIG.placeholderByDefault, false)
  assert.equal(DEFAULT_CONFIG.promptTemplate, DEFAULT_PROMPT_TEMPLATE)
  assert.equal(builtinPromptTemplate(false), DEFAULT_PROMPT_TEMPLATE)
  assert.equal(builtinPromptTemplate(true), DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE)
  assert.ok(!DEFAULT_PROMPT_TEMPLATE.includes('.deadbeef'))
  assert.ok(DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE.includes('.deadbeef'))
  assert.ok(resolvePromptText({ contextDir: 'notes', placeholderByDefault: true }).includes('.deadbeef'))
  assert.ok(resolvePromptText({
    contextDir: 'notes',
    placeholderByDefault: true,
    promptTemplate: DEFAULT_PROMPT_TEMPLATE,
  }).includes('.deadbeef'))
  assert.equal(resolvePromptText({
    contextDir: 'notes',
    placeholderByDefault: true,
    promptTemplate: 'Custom {{dir}}',
    hasPromptOverride: true,
  }), `Custom notes\n\n${resolvePromptText({ contextDir: 'notes', placeholderByDefault: true }).split('\n').slice(2, 4).join('\n')}`)
  assert.equal(resolvePromptText({
    contextDir: 'notes',
    placeholderByDefault: true,
    promptTemplate: 'Header {{dir}}\n{{lifecycle}}\nFooter',
    hasPromptOverride: true,
  }), `Header notes\n${resolvePromptText({ contextDir: 'notes', placeholderByDefault: true }).split('\n').slice(2, 4).join('\n')}\nFooter`)
  assert.equal(resolvePromptText({
    contextDir: 'notes',
    placeholderByDefault: true,
    promptTemplate: 'Custom {{dir}} already mentions .deadbeef',
    hasPromptOverride: true,
  }), 'Custom notes already mentions .deadbeef')
  assert.equal(resolvePromptText({
    contextDir: 'notes',
    placeholderByDefault: true,
    promptTemplate: '  \n ',
    hasPromptOverride: true,
  }), '')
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

test('parseMarkdownPathTarget, matchContextTargets, extractContextTargets, and handoff', () => {
  assert.deepEqual(parseMarkdownPathTarget('tasks/dir/'), { path: 'tasks/dir/', directory: true })
  assert.deepEqual(parseMarkdownPathTarget('tasks/a.md#L12-L30'), { path: 'tasks/a.md', directory: false })
  assert.deepEqual(parseMarkdownPathTarget('tasks/a.md:42:5'), { path: 'tasks/a.md', directory: false })
  assert.deepEqual(parseMarkdownPathTarget('tasks/my%20note.md:10'), { path: 'tasks/my note.md', directory: false })
  assert.deepEqual(parseMarkdownPathTarget('file:///Users/demo/tasks/a%20b.md#L3'), { path: '/Users/demo/tasks/a b.md', directory: false })
  assert.deepEqual(parseMarkdownPathTarget('file:///C:/work/tasks/a.md'), { path: 'C:/work/tasks/a.md', directory: false })
  assert.equal(parseMarkdownPathTarget('https://example.com/tasks/a.md'), undefined)
  assert.equal(parseMarkdownPathTarget('dsh-session:abc'), undefined)
  assert.equal(parseMarkdownPathTarget('tasks/dir/:12'), undefined)
  assert.equal(parseMarkdownPathTarget('tasks/%E0%A4%A.md'), undefined)
  assert.equal(formatContextMention('/tmp/bad"quote.md'), undefined)
  assert.equal(formatContextMention('/repo/tasks/my dir/'), '@"/repo/tasks/my dir/"')

  // Already-decoded filenames containing literal '%' match without URL decoding failures.
  const percentFiles = matchContextTargets({
    targetPaths: ['/repo/docs/context/2026-12-24-demo/100%-coverage.md'],
    contextDir: 'docs/context',
    cwd: '/repo',
  })
  assert.deepEqual(percentFiles, [
    {
      kind: 'file',
      path: '/repo/docs/context/2026-12-24-demo/100%-coverage.md',
      subpath: '2026-12-24-demo/100%-coverage.md',
      label: '100%-coverage.md',
      mention: '@/repo/docs/context/2026-12-24-demo/100%-coverage.md',
    },
  ])

  const md = [
    '- [Task A dir](tasks/2026-12-24-alpha/)',
    '- [Dup Task A dir](file:///repo/tasks/2026-12-24-alpha/#goal)',
    '- [Task A](</repo/tasks/2026-12-24-alpha/README.md#L10-L20>)',
    '- [Duplicate A](tasks/2026-12-24-alpha/README.md:5)',
    '- [Task B](tasks/2026-12-24-beta/README.md)',
    '- [Spaced dir](<tasks/my folder/>)',
    '- [Spaced](<tasks/my folder/plan notes.md>)',
    '- [Evidence A](tasks/a/evidence/)',
    '- [Evidence B](tasks/b/evidence/)',
    '- [Context root](tasks/)',
    '- [Context root URI](file:///repo/tasks/)',
    '- [Bad line on dir](tasks/dir/:12)',
    '- [Sibling](tasks-old/README.md)',
    '- [Archive](archive/tasks/2026-12-24-alpha/README.md)',
    '- [Escape](tasks/../README.md)',
  ].join('\n')

  const targets = extractContextTargets({ markdown: md, contextDir: 'tasks', cwd: '/repo' })
  assert.deepEqual(targets, [
    {
      kind: 'directory',
      path: '/repo/tasks/2026-12-24-alpha/',
      subpath: '2026-12-24-alpha/',
      label: '2026-12-24-alpha/',
      mention: '@/repo/tasks/2026-12-24-alpha/',
    },
    {
      kind: 'file',
      path: '/repo/tasks/2026-12-24-alpha/README.md',
      subpath: '2026-12-24-alpha/README.md',
      label: '2026-12-24-alpha/README.md',
      mention: '@/repo/tasks/2026-12-24-alpha/README.md',
    },
    {
      kind: 'file',
      path: '/repo/tasks/2026-12-24-beta/README.md',
      subpath: '2026-12-24-beta/README.md',
      label: '2026-12-24-beta/README.md',
      mention: '@/repo/tasks/2026-12-24-beta/README.md',
    },
    {
      kind: 'directory',
      path: '/repo/tasks/my folder/',
      subpath: 'my folder/',
      label: 'my folder/',
      mention: '@"/repo/tasks/my folder/"',
    },
    {
      kind: 'file',
      path: '/repo/tasks/my folder/plan notes.md',
      subpath: 'my folder/plan notes.md',
      label: 'plan notes.md',
      mention: '@"/repo/tasks/my folder/plan notes.md"',
    },
    {
      kind: 'directory',
      path: '/repo/tasks/a/evidence/',
      subpath: 'a/evidence/',
      label: 'a/evidence/',
      mention: '@/repo/tasks/a/evidence/',
    },
    {
      kind: 'directory',
      path: '/repo/tasks/b/evidence/',
      subpath: 'b/evidence/',
      label: 'b/evidence/',
      mention: '@/repo/tasks/b/evidence/',
    },
  ])

  const handoff = composeHandoffPayload({ targets: targets.slice(0, 4), contextDir: 'tasks', locale: 'zh' })
  assert.equal(
    handoff.promptText,
    `@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md @/repo/tasks/2026-12-24-beta/README.md @"/repo/tasks/my folder/"\n\n${DEFAULT_OPENINGS.zh}`,
  )
  const emptyOpening = composeHandoffPayload({ targets: targets.slice(0, 2), contextDir: 'tasks', openingTemplate: '' })
  assert.equal(emptyOpening.promptText, '@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md')
  assert.equal(composeHandoffPayload({ targets: [] }).promptText, '')
})

test('lifecycle naming, template rendering, promotion, metadata, and placeholder limits', () => {
  assert.equal(formatLocalDate(new Date(2026, 11, 21, 23, 30, 0)), '2026-12-21')
  assert.deepEqual(validateRecordDate('2026-12-24'), { date: '2026-12-24', year: '2026' })
  assert.throws(() => validateRecordDate('2026-02-30'), /Invalid calendar date/)
  assert.throws(() => validateRecordDate('2026/12/24'), /YYYY-MM-DD/)

  assert.equal(validateRecordSlug('fix-sidebar'), 'fix-sidebar')
  assert.throws(() => validateRecordSlug('2026-12-21-already-dated'), /without a YYYY-MM-DD prefix.*already-dated" with --date 2026-12-21/)
  assert.throws(() => validateRecordSlug('_template'), /Invalid task slug/)
  assert.throws(() => validateRecordSlug('../escape'), /Invalid task slug/)
  assert.throws(() => validateRecordSlug('UpperCase'), /Invalid task slug/)

  assert.deepEqual(parseRecordName('2026-12-24-alpha'), {
    name: '2026-12-24-alpha',
    date: '2026-12-24',
    year: '2026',
    slug: 'alpha',
  })
  assert.equal(parseRecordName('2026-02-30-alpha'), undefined)
  assert.equal(parseRecordName('not-dated'), undefined)

  const defaultDoc = renderDefaultRecordTemplate({ title: 'Price $100', date: '2026-12-24', placeholder: true })
  assert.ok(defaultDoc.startsWith('# Price $100\n\n- Status: placeholder\n- Started: 2026-12-24'))
  assert.deepEqual(extractRecordReadmeMeta(defaultDoc, 'fallback'), { title: 'Price $100', status: 'placeholder' })

  const promotedEn = promoteRecordReadmeStatus(defaultDoc)
  assert.equal(promotedEn.updated, true)
  assert.ok(promotedEn.text.includes('- Status: in-progress'))
  assert.equal(promoteRecordReadmeStatus(promotedEn.text).updated, false)

  const tokenRendered = renderRecordTemplate({
    template: '# {{title}}\n- Status: {{status}}\n- Started: {{date}}\n- Record: {{dir}}/{{name}} ({{slug}})\n- Area: billing\n',
    title: 'Save $& literally',
    date: '2026-12-24',
    slug: 'save-cost',
    name: '2026-12-24-save-cost',
    contextDir: 'docs/context',
    placeholder: true,
  })
  assert.ok(tokenRendered.includes('# Save $& literally'))
  assert.ok(tokenRendered.includes('- Record: docs/context/2026-12-24-save-cost (save-cost)'))

  // Exact placeholder threshold: 8 lines / 400 chars pass; 9 lines or 401 chars fail.
  assert.equal(PLACEHOLDER_LIMITS.maxSubstantiveLines, 8)
  assert.equal(PLACEHOLDER_LIMITS.maxSubstantiveChars, 400)

  const templateText = '# <Title>\n\n- Status: placeholder\n- Area: \n'
  const okAtLimit = evaluatePlaceholderContent({
    templateText,
    readmeText: [
      '# Note',
      '- Status: placeholder',
      '- Area: payments',
      ...Array.from({ length: 8 }, (_, idx) => `- Item ${idx + 1}`),
    ].join('\n'),
  })
  assert.equal(okAtLimit.looksLikePlaceholder, true)
  assert.equal(okAtLimit.substantiveLines, 8)

  const overLines = evaluatePlaceholderContent({
    templateText,
    readmeText: ['# Note', ...Array.from({ length: 9 }, (_, idx) => `- Item ${idx + 1}`)].join('\n'),
  })
  assert.equal(overLines.looksLikePlaceholder, false)
  assert.match(overLines.reasons[0]!, /substantive line/)

  const overChars = evaluatePlaceholderContent({
    templateText,
    readmeText: `# Long\n\n${'a'.repeat(401)}\n`,
  })
  assert.equal(overChars.looksLikePlaceholder, false)
  assert.equal(overChars.substantiveLines, 1)
  assert.match(overChars.reasons[0]!, /char\(s\) beyond template/)

  const established = evaluatePlaceholderContent({
    readmeText: '# Real\n\n- [x] Done\n',
    extraFiles: ['out/report.md'],
    externalReferences: [{ file: 'docs/DESIGN.md', line: 12 }],
  })
  assert.equal(established.looksLikePlaceholder, false)
  assert.equal(established.completedCheckboxes, 1)
  assert.equal(established.reasons.length, 3)
})
