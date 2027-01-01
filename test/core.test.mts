import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ContextContinuationError,
  DEFAULT_ACTIVE_WARNING_THRESHOLD,
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_CONFIG,
  DEFAULT_OPENINGS,
  DEFAULT_PROMPT_TEMPLATE,
  MCP_CONTEXT_RECORDS_DESCRIPTION,
  CONTAINED_LAYOUT,
  MCP_SERVER_INSTRUCTIONS,
  composeHandoffPayload,
  defaultOpeningForLocale,
  evaluatePlaceholderContent,
  exceedsActiveThreshold,
  expandDirPlaceholder,
  extractAssistantMarkdown,
  extractContextTargets,
  formatContextMention,
  formatLocalDate,
  httpStatusForContextErrorCode,
  isArchiveInsideContextDir,
  isPlainObject,
  matchContextTargets,
  normalizeContextDir,
  parseMarkdownPathTarget,
  parseRecordFilePath,
  parseRecordName,
  previewList,
  renderRecordTemplate,
  resolveOpeningText,
  resolvePromptText,
  scanMarkdownLinkDestinations,
  templateConfigFromOptionalString,
  toContextContinuationError,
  validateContextDir,
  validateRecordDate,
  validateRecordSlug,
  validateWorkspaceContextDir,
  applyWorkspaceContextPatch,
  compileRecordQuery,
  evaluateRecordSearch,
  foldSearchText,
  formatSearchPreview,
  isEmptyWorkspaceContextConfig,
  parseWorkspaceContextConfig,
  parseWorkspaceContextPatch,
} from '../dist/core/index.js'

test('validateContextDir accepts valid paths, rejects invalid ones, and normalizeContextDir falls back', () => {
  assert.deepEqual(validateContextDir('tasks'), { ok: true, normalized: 'tasks' })
  assert.deepEqual(validateContextDir('  ./tasks/records/  '), { ok: true, normalized: 'tasks/records' })
  assert.deepEqual(validateContextDir('/Users/demo/notes/'), { ok: true, normalized: '/Users/demo/notes' })
  assert.deepEqual(validateContextDir('C:\\work\\context dir\\'), { ok: true, normalized: 'C:/work/context dir' })
  assert.deepEqual(validateContextDir('docs//active/./notes'), { ok: true, normalized: 'docs/active/notes' })

  for (const [input, reason] of [
    ['   ', 'empty'],
    ['/', 'root'],
    ['.', 'root'],
    ['C:/', 'root'],
    ['//server/share/tasks', 'root'],
    ['../tasks', 'traversal'],
    ['tasks/../secrets', 'traversal'],
    ['tasks/"bad"', 'control-or-quote'],
    ['tasks\nnotes', 'control-or-quote'],
  ] as const) {
    assert.deepEqual(validateContextDir(input), { ok: false, reason }, input)
  }
  assert.equal(normalizeContextDir(undefined), 'tasks')
  assert.equal(normalizeContextDir('../outside'), 'tasks')
  assert.equal(normalizeContextDir('./work/tasks/'), 'work/tasks')
})

test('prompt templates, placeholder mode rules, and localized openings', () => {
  assert.equal(
    expandDirPlaceholder('Store in {{dir}}/ and keep {{other}} literal ({{dir}}).', 'records'),
    'Store in records/ and keep {{other}} literal (records).',
  )
  const active = resolvePromptText({})
  assert.ok(active.includes('tasks/') && active.includes('context_records') && !active.includes('fbcc') && active.includes('`list` or `search`') && active.includes('read-only background') && active.includes('single trailing list') && !active.includes('{{dir}}'))
  assert.ok(active.includes('Pass a path in the target project as `workspace` when targeting another repository/subproject or over unlocked MCP (server cwd may differ from the session workspace).'))

  const placeholder = resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'builtin' } })
  const lifecycle = resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: '{{lifecycle}}' } })
  assert.ok(placeholder.includes(lifecycle) && lifecycle.includes('placeholder: false') && lifecycle.includes('`body`'))
  assert.ok(placeholder.includes('context_records') && placeholder.includes('read-only background'))
  for (const prompt of [active, placeholder]) {
    assert.equal(prompt.match(/session history/g)?.length, 1)
    assert.ok(prompt.includes('only on request or for missing evidence that affects the next step'))
    assert.ok(prompt.includes('Verify attribution against the original message'))
  }
  assert.doesNotMatch(lifecycle, /session history/)
  // Custom template identical to built-in text stays custom (appends lifecycle rather than swapping templates).
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: DEFAULT_PROMPT_TEMPLATE } }),
    `${expandDirPlaceholder(DEFAULT_PROMPT_TEMPLATE, 'notes')}\n\n${lifecycle}`,
  )
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: 'Custom {{dir}}' } }),
    `Custom notes\n\n${lifecycle}`,
  )
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: 'H {{dir}}\n{{lifecycle}}\nF' } }),
    `H notes\n${lifecycle}\nF`,
  )
  assert.equal(resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'disabled' } }), '')

  assert.equal(MCP_SERVER_INSTRUCTIONS.includes('\n'), false)
  for (const snippet of [
    'here, in an opted-in parent, or in a child project with .fbcc/',
    'pass a project path as workspace when accepted',
    'context_records before starting work',
    '.fbcc/',
    'only on request',
    'no subagents',
  ]) {
    assert.ok(MCP_SERVER_INSTRUCTIONS.includes(snippet), snippet)
  }
  for (const snippet of [
    'Root session only; subagents must not call.',
    'omit discarded drafts',
    'placeholder: false',
    'establish',
    'archive',
    'another repository/subproject or over unlocked MCP',
    'session history',
    'single trailing list',
  ]) {
    assert.ok(MCP_CONTEXT_RECORDS_DESCRIPTION.includes(snippet), snippet)
  }

  assert.equal(defaultOpeningForLocale('zh-CN'), DEFAULT_OPENINGS.zh)
  assert.equal(defaultOpeningForLocale('fr_FR'), DEFAULT_OPENINGS.fr)
  assert.equal(defaultOpeningForLocale('unknown-xx'), DEFAULT_OPENINGS.en)
  assert.deepEqual(DEFAULT_CONFIG, {
    placeholderByDefault: false,
    prompt: { mode: 'builtin' },
    opening: { mode: 'builtin' },
  })
  assert.equal(DEFAULT_ARCHIVE_DIR, 'archive')
  assert.equal(DEFAULT_ACTIVE_WARNING_THRESHOLD, 40)
  assert.equal(exceedsActiveThreshold(40, 40), false)
  assert.equal(exceedsActiveThreshold(41, 40), true)
  assert.equal(exceedsActiveThreshold(100, 0), false)
  assert.equal(exceedsActiveThreshold(1, -1), false)
  assert.deepEqual(templateConfigFromOptionalString(undefined), { mode: 'builtin' })
  assert.deepEqual(templateConfigFromOptionalString('  '), { mode: 'disabled' })
  assert.deepEqual(templateConfigFromOptionalString('Hi {{dir}}'), { mode: 'custom', template: 'Hi {{dir}}' })
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'builtin' }, localizedDefaultOpening: 'Read {{dir}}/.' }),
    'Read notes/.',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'disabled' }, localizedDefaultOpening: 'Read {{dir}}/.' }),
    '',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'custom', template: 'Go {{dir}}/' }, locale: 'zh' }),
    'Go notes/',
  )
})

test('markdown link scanning, target matching (file & directory), and handoff composition', () => {
  assert.equal(
    extractAssistantMarkdown([{ kind: 'reasoning', text: 'skip' }, { kind: 'text', text: 'A' }, { kind: 'text', text: '' }, { kind: 'text', text: 'B' }]),
    'A\n\nB',
  )
  const scanned = scanMarkdownLinkDestinations([
    '[inline](tasks/a.md "t"), [angle](<tasks/my task/b.md>), [ref][p], [col][], [sc].',
    'Skip `code [c](tasks/ic.md)` and ![img](tasks/img.png). Wrap [![t](tasks/t.png)](tasks/w.md).',
    '```md\n[f](tasks/f.md)\n```\n~~~\n[z](tasks/z.md)\n~~~',
    '[p]: <tasks/p.md>\n[col]: tasks/col.md\n[sc]: tasks/sc.md',
  ].join('\n'))
  assert.deepEqual(scanned, ['tasks/a.md', 'tasks/my task/b.md', 'tasks/p.md', 'tasks/col.md', 'tasks/sc.md', 'tasks/w.md'])

  assert.equal(formatContextMention('/tmp/bad"quote.md'), undefined)
  assert.equal(formatContextMention('/repo/tasks/my dir/'), '@"/repo/tasks/my dir/"')
  assert.deepEqual(parseMarkdownPathTarget('file:///C:/work/tasks/a.md'), { path: 'C:/work/tasks/a.md', directory: false })

  // Already-decoded literal '%' must not fail URI decoding.
  assert.deepEqual(
    matchContextTargets({ targetPaths: ['/repo/docs/context/2026-12-24-demo/100%-coverage.md'], contextDir: 'docs/context', cwd: '/repo' }),
    [{ kind: 'file', path: '/repo/docs/context/2026-12-24-demo/100%-coverage.md', subpath: '2026-12-24-demo/100%-coverage.md', label: '100%-coverage.md', mention: '@/repo/docs/context/2026-12-24-demo/100%-coverage.md' }],
  )

  const md = [
    '[a](tasks/2026-12-24-alpha/) [a-dup](file:///repo/tasks/2026-12-24-alpha/#goal)',
    '[a-f](</repo/tasks/2026-12-24-alpha/README.md#L10-L20>) [a-f2](tasks/2026-12-24-alpha/README.md:5)',
    '[b-f](tasks/2026-12-24-beta/README.md) [sd](<tasks/my folder/>) [sf](<tasks/my folder/plan notes.md>)',
    '[ea](tasks/a/evidence/) [eb](tasks/b/evidence/)',
    '[root](tasks/) [root-u](file:///repo/tasks/) [dl](tasks/dir/:12)',
    '[web](https://example.com/tasks/a.md) [sch](dsh-session:abc) [bad](tasks/%E0%A4%A.md)',
    '[sib](tasks-old/README.md) [arc](archive/tasks/2026-12-24-alpha/README.md) [esc](tasks/../README.md)',
  ].join('\n')
  const targets = extractContextTargets({ markdown: md, contextDir: 'tasks', cwd: '/repo' })
  assert.deepEqual(targets.map(t => ({ kind: t.kind, label: t.label, mention: t.mention })), [
    { kind: 'directory', label: '2026-12-24-alpha/', mention: '@/repo/tasks/2026-12-24-alpha/' },
    { kind: 'file', label: '2026-12-24-alpha/README.md', mention: '@/repo/tasks/2026-12-24-alpha/README.md' },
    { kind: 'file', label: '2026-12-24-beta/README.md', mention: '@/repo/tasks/2026-12-24-beta/README.md' },
    { kind: 'directory', label: 'my folder/', mention: '@"/repo/tasks/my folder/"' },
    { kind: 'file', label: 'plan notes.md', mention: '@"/repo/tasks/my folder/plan notes.md"' },
    { kind: 'directory', label: 'a/evidence/', mention: '@/repo/tasks/a/evidence/' },
    { kind: 'directory', label: 'b/evidence/', mention: '@/repo/tasks/b/evidence/' },
  ])

  assert.equal(
    composeHandoffPayload({ targets: targets.slice(0, 4), contextDir: 'tasks', locale: 'zh' }).promptText,
    `@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md @/repo/tasks/2026-12-24-beta/README.md @"/repo/tasks/my folder/"\n\n${DEFAULT_OPENINGS.zh}`,
  )
  assert.equal(
    composeHandoffPayload({ targets: targets.slice(0, 2), contextDir: 'tasks', opening: { mode: 'disabled' } }).promptText,
    '@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md',
  )
  assert.equal(composeHandoffPayload({ targets: [] }).promptText, '')
  const withOpeningDir = composeHandoffPayload({
    targets: targets.slice(0, 1),
    contextDir: 'tasks',
    openingDir: '/repo/tasks',
    opening: { mode: 'custom', template: 'Resume {{dir}}/' },
  })
  assert.equal(withOpeningDir.contextDir, 'tasks')
  assert.equal(withOpeningDir.openingText, 'Resume /repo/tasks/')
  assert.equal(withOpeningDir.promptText, '@/repo/tasks/2026-12-24-alpha/\n\nResume /repo/tasks/')

  // Trailing cluster skips earlier incidental links and trailing sign-off prose.
  const narrative = [
    'Checked [old](tasks/2026-01-01-old/README.md) earlier; unrelated.',
    'Applied fix and ran tests.',
    'Updated [now/](tasks/2026-12-24-now/)\n\nAnd [plan](tasks/2026-12-24-now/plan.md).',
    'Let me know if you want to continue.',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: narrative, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['2026-12-24-now/', 'plan.md'],
  )
  assert.deepEqual(
    extractContextTargets({ markdown: narrative, contextDir: 'tasks', cwd: '/repo', scope: 'all' }).map(t => t.label),
    ['README.md', '2026-12-24-now/', 'plan.md'],
  )

  // Trailing cluster bridges only single-line colon lead-ins (with optional emphasis markers).
  const bridgedLeadIn = [
    'Earlier [old](tasks/2026-01-01-old/README.md).',
    'Applied changes and verified.',
    'Main record: [README.md](tasks/2026-12-24-now/README.md).',
    '详细数据见：',
    '- [report.md](tasks/2026-12-24-now/report.md)',
    '**补充材料：**',
    '- [notes.md](tasks/2026-12-24-now/notes.md)',
    '*See also:*',
    '- [extra.md](tasks/2026-12-24-now/extra.md)',
    'Done.',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: bridgedLeadIn, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['README.md', 'report.md', 'notes.md', 'extra.md'],
  )
  // Headings and non-colon emphasis lines always break the trailing cluster.
  for (const [label, md] of [
    ['non-colon-bold', 'First [old](tasks/2026-01-01-old/README.md).\n\n**补充材料**\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['italic-sentence', 'First [old](tasks/2026-01-01-old/README.md).\n\n*All checks passed.*\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['nested-heading', '## Related Context\n\n- [old.md](tasks/2026-01-01-old/old.md)\n\n### Details\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['h2-to-h3', '## 排查结论\n\n根因与 [old](tasks/2025-05-01-old/) 相同。\n\n### 本轮记录\n\n已写入 [now.md](tasks/2026-12-24-now/now.md)。'],
    ['sibling-h2', '## 背景回顾\n\n参考 [old](tasks/2026-01-01-old/)。\n\n## 本轮记录\n\n已写入 [now.md](tasks/2026-12-24-now/now.md)。'],
    ['sibling-h3', '### Details\n\n- [old.md](tasks/2026-01-01-old/old.md)\n\n### Follow-up\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['h1-cut', '# 总结\n\n参考 [old](tasks/2026-01-01-old/)。\n\n## 本轮记录\n\n已写入 [now.md](tasks/2026-12-24-now/now.md)。'],
    ['link-in-lead-in', 'First [old](tasks/2026-01-01-old/README.md).\n\nSee [outside](docs/guide.md):\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['double-lead-in', 'First [old](tasks/2026-01-01-old/README.md).\n\nLead one:\n\nLead two:\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
    ['prose-gap', 'First [old](tasks/2026-01-01-old/README.md).\n\nAn ordinary sentence.\n\n- [now.md](tasks/2026-12-24-now/now.md)'],
  ] as const) {
    assert.deepEqual(
      extractContextTargets({ markdown: md, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
      ['now.md'],
      label,
    )
  }
})

test('pure lifecycle rules: naming, literal template rendering and discard protection', () => {
  assert.equal(formatLocalDate(new Date(2026, 11, 21, 23, 30, 0)), '2026-12-21')
  assert.deepEqual(validateRecordDate('2026-12-24'), { date: '2026-12-24', year: '2026' })
  assert.throws(() => validateRecordDate('2026-02-30'), /Invalid calendar date/)
  assert.throws(() => validateRecordDate('2026/12/24'), /YYYY-MM-DD/)

  assert.equal(validateRecordSlug('fix-sidebar'), 'fix-sidebar')
  assert.throws(() => validateRecordSlug('2026-12-21-already-dated'), /without a YYYY-MM-DD prefix.*already-dated" with --date 2026-12-21/)
  for (const bad of ['_template', '../escape', 'UpperCase']) {
    assert.throws(() => validateRecordSlug(bad), /Invalid task slug/, bad)
  }
  assert.deepEqual(parseRecordName('2026-12-24-alpha'), { name: '2026-12-24-alpha', date: '2026-12-24', year: '2026', slug: 'alpha' })
  assert.equal(parseRecordName('2026-02-30-alpha'), undefined)
  assert.equal(parseRecordName('not-dated'), undefined)
  assert.deepEqual(parseRecordFilePath('README.md'), ['README.md'])
  assert.deepEqual(parseRecordFilePath('docs/plan.md'), ['docs', 'plan.md'])
  for (const bad of ['', '/etc/passwd', 'docs/', 'a/b/c.md', '../README.md', '.fbcc.json', 'docs/.env', 'scratch/tmp.md', 'docs\\x.md', 'a\0b']) {
    assert.equal(parseRecordFilePath(bad), undefined, JSON.stringify(bad))
  }

  const rendered = renderRecordTemplate({
    ...parseRecordName('2026-12-24-save-cost')!,
    template: '# {{title}}\n{{date}} {{dir}}/{{name}} ({{slug}})\n',
    title: 'Save $& {{date}} literally',
    dir: 'docs/context',
  })
  assert.equal(rendered, '# Save $& {{date}} literally\n2026-12-24 docs/context/2026-12-24-save-cost (save-cost)\n')
  assert.equal(evaluatePlaceholderContent({ readmeText: rendered, templateText: rendered }).discardProtected, false)
  assert.equal(evaluatePlaceholderContent({ readmeText: `${rendered}- 做：确认`, templateText: rendered }).discardProtected, true)
  const established = evaluatePlaceholderContent({
    readmeText: '# Real\n- [x] Done\n',
    extraFiles: ['out/report.md'],
    externalReferences: [{ file: 'docs/DESIGN.md', line: 12 }],
  })
  assert.equal(established.discardProtected, true)
  assert.equal(established.extraFilesTruncated, undefined)
  assert.equal(established.reasons.length, 3)

  const truncated = evaluatePlaceholderContent({
    readmeText: '# Real\n',
    extraFiles: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
    extraFilesTruncated: true,
  })
  assert.equal(truncated.discardProtected, true)
  assert.equal(truncated.extraFilesTruncated, true)
  assert.equal(truncated.reasons[0], 'extra files present (more than 5, first 5: a.md, b.md, c.md, d.md, e.md)')

  const emptyTruncated = evaluatePlaceholderContent({
    readmeText: '  \n',
    extraFiles: [],
    extraFilesTruncated: true,
  })
  assert.equal(emptyTruncated.discardProtected, false)
  assert.equal(emptyTruncated.extraFilesTruncated, undefined)

  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject([]), false)
  assert.equal(isPlainObject(null), false)
  assert.equal(previewList(['a', 'b', 'c'], 2), 'a, b, +1 more')

  assert.equal(httpStatusForContextErrorCode('not-found'), 404)
  for (const code of ['already-exists', 'scratch-not-empty', 'discard-protected'] as const) {
    assert.equal(httpStatusForContextErrorCode(code), 409)
  }
  for (const code of ['invalid-input', 'missing-template', 'reserved-directory', 'outside-context', 'not-a-directory'] as const) {
    assert.equal(httpStatusForContextErrorCode(code), 400)
  }
  assert.equal(toContextContinuationError(new Error('boom'), 'not-found').code, 'not-found')
  const domain = new ContextContinuationError('outside-context', 'nope')
  assert.equal(toContextContinuationError(domain, 'not-found'), domain)
})

test('workspace config validation rejects absolute paths and prompt injection, and merges canonically', () => {
  assert.deepEqual(validateWorkspaceContextDir('./docs/notes/'), { ok: true, normalized: 'docs/notes' })
  for (const [input, reason] of [
    ['/abs/tasks', 'absolute'],
    ['\\win\\tasks', 'absolute'],
    ['C:/work/tasks', 'absolute'],
    ['../escape', 'traversal'],
    ['', 'empty'],
    ['.', 'root'],
    ['tasks/"q"', 'control-or-quote'],
  ] as const) {
    assert.deepEqual(validateWorkspaceContextDir(input), { ok: false, reason }, input)
  }

  for (const [ctxDir, arcDir] of [
    ['tasks', 'tasks'],
    ['docs', 'docs/old'],
    ['archive', DEFAULT_ARCHIVE_DIR],
    ['archive/archive', DEFAULT_ARCHIVE_DIR],
    ['.fbcc/tasks', '.fbcc'],
  ] as const) {
    assert.equal(isArchiveInsideContextDir(ctxDir, arcDir), true, `${ctxDir} vs ${arcDir}`)
  }
  for (const [ctxDir, arcDir] of [
    ['docs/tasks', 'docs/archive'],
    ['archive/tasks', DEFAULT_ARCHIVE_DIR],
    ['archive', 'old'],
    [CONTAINED_LAYOUT.contextDir, CONTAINED_LAYOUT.archiveRootDir],
  ] as const) {
    assert.equal(isArchiveInsideContextDir(ctxDir, arcDir), false, `${ctxDir} vs ${arcDir}`)
  }

  assert.deepEqual(parseWorkspaceContextConfig('bad'), {})
  assert.deepEqual(parseWorkspaceContextConfig({
    contextDir: '/abs/evil',
    archiveRootDir: '/abs/arc',
    placeholderByDefault: true,
    requireTemplate: 'yes',
    prompt: { mode: 'custom', template: 'injected' },
    opening: { mode: 'custom', template: 'Read {{dir}}' },
    extra: 1,
  }), {
    placeholderByDefault: true,
    opening: { mode: 'custom', template: 'Read {{dir}}' },
  })
  assert.deepEqual(parseWorkspaceContextConfig({ contextDir: 'docs', archiveRootDir: 'docs/old' }), {
    contextDir: 'docs',
  })
  assert.deepEqual(parseWorkspaceContextConfig({ contextDir: 'archive' }), {})
  assert.deepEqual(parseWorkspaceContextConfig({ contextDir: 'archive', archiveRootDir: 'old' }), {
    contextDir: 'archive',
    archiveRootDir: 'old',
  })
  assert.equal(isEmptyWorkspaceContextConfig({}), true)
  assert.equal(isEmptyWorkspaceContextConfig({ childRepos: true }), false)
  assert.equal(isEmptyWorkspaceContextConfig({ childRepos: ['apps/a'] }), false)
  assert.equal(isEmptyWorkspaceContextConfig({ archiveRootDir: 'old' }), false)
  assert.equal(isEmptyWorkspaceContextConfig({ requireTemplate: false }), false)

  assert.deepEqual(parseWorkspaceContextConfig({ childRepos: true }), { childRepos: true })
  assert.deepEqual(parseWorkspaceContextConfig({ childRepos: false }), {})
  assert.deepEqual(parseWorkspaceContextConfig({ childRepos: [] }), {})
  assert.deepEqual(parseWorkspaceContextConfig({ childRepos: ['./b/', 'a', 'a', '/abs', '../up', 42] }), { childRepos: ['a', 'b'] })

  assert.equal(parseWorkspaceContextPatch({ prompt: { mode: 'disabled' } }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ childRepos: 'apps/a' }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ childRepos: [123] }).ok, false)
  for (const bad of ['', '.', '/abs', '../up', 'apps/"q"', 'apps\nx']) {
    assert.equal(parseWorkspaceContextPatch({ childRepos: [bad] }).ok, false, JSON.stringify(bad))
  }
  assert.deepEqual(parseWorkspaceContextPatch({ childRepos: false }), { ok: true, value: { childRepos: null } })
  assert.deepEqual(parseWorkspaceContextPatch({ childRepos: [] }), { ok: true, value: { childRepos: null } })
  assert.deepEqual(parseWorkspaceContextPatch({ childRepos: null }), { ok: true, value: { childRepos: null } })
  assert.deepEqual(parseWorkspaceContextPatch({ childRepos: true }), { ok: true, value: { childRepos: true } })
  assert.deepEqual(parseWorkspaceContextPatch({ childRepos: ['./b/', 'a', 'b'] }), { ok: true, value: { childRepos: ['a', 'b'] } })
  assert.equal(parseWorkspaceContextPatch({ contextDir: '/abs' }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ archiveRootDir: '/abs' }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ archiveRootDir: '../escape' }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ archiveRootDir: 123 }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ opening: { mode: 'custom', template: '   ' } }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ placeholderByDefault: 'true' }).ok, false)
  const validPatch = parseWorkspaceContextPatch({
    opening: { mode: 'disabled' },
    requireTemplate: true,
    archiveRootDir: './history/',
    contextDir: './records/',
    childRepos: ['./z/', 'a'],
  })
  assert.ok(validPatch.ok)
  const merged = applyWorkspaceContextPatch({ placeholderByDefault: true }, validPatch.value)
  assert.deepEqual(Object.keys(merged), ['childRepos', 'contextDir', 'archiveRootDir', 'placeholderByDefault', 'requireTemplate', 'opening'])
  assert.deepEqual(merged.childRepos, ['a', 'z'])
  // Preserves colliding paths so writeWorkspaceContextConfig can reject them strictly.
  assert.deepEqual(applyWorkspaceContextPatch({ contextDir: 'docs' }, { archiveRootDir: 'docs/old' }), {
    contextDir: 'docs',
    archiveRootDir: 'docs/old',
  })
  assert.deepEqual(applyWorkspaceContextPatch(merged, { childRepos: false }), {
    contextDir: 'records',
    archiveRootDir: 'history',
    placeholderByDefault: true,
    requireTemplate: true,
    opening: { mode: 'disabled' },
  })
  assert.deepEqual(applyWorkspaceContextPatch(merged, { childRepos: [] }), {
    contextDir: 'records',
    archiveRootDir: 'history',
    placeholderByDefault: true,
    requireTemplate: true,
    opening: { mode: 'disabled' },
  })
  assert.deepEqual(applyWorkspaceContextPatch(merged, {
    childRepos: null,
    contextDir: null,
    archiveRootDir: null,
    placeholderByDefault: null,
    requireTemplate: null,
    opening: null,
  }), {})
})

test('pure record search query compilation, preview windowing, and scoring', () => {
  assert.throws(() => compileRecordQuery('   '), /non-empty/)
  assert.throws(() => compileRecordQuery('"" "   "'), /at least one search term/)

  assert.equal(foldSearchText('ＡＰＩ Ｖｅｃｔｏｒ'), 'api vector')
  assert.deepEqual(compileRecordQuery('  Foo "exact phrase" foo BAR  '), {
    raw: 'Foo "exact phrase" foo BAR',
    phrase: 'foo exact phrase foo bar',
    terms: ['foo', 'exact phrase', 'bar'],
  })
  assert.deepEqual(compileRecordQuery('"unbalanced tail query'), {
    raw: '"unbalanced tail query',
    phrase: 'unbalanced tail query',
    terms: ['unbalanced', 'tail', 'query'],
  })

  const longLine = `${'prefix '.repeat(20)}TARGET_TOKEN${' suffix'.repeat(20)}`
  const preview = formatSearchPreview(longLine, longLine.indexOf('TARGET_TOKEN'), 'TARGET_TOKEN'.length, 40)
  assert.ok(preview.length <= 40 && preview.startsWith('…') && preview.endsWith('…') && preview.includes('TARGET_TOKEN'), preview)

  const multiTerm = compileRecordQuery('向量 延迟')
  assert.equal(evaluateRecordSearch({
    query: multiTerm,
    name: '2026-12-29-only-one',
    title: '向量检索',
    files: ['README.md'],
    fileTexts: [{ file: 'README.md', text: '这里只有向量。' }],
  }), undefined)

  const matchedAcrossFields = evaluateRecordSearch({
    query: multiTerm,
    name: '2026-12-29-vector',
    title: '向量检索',
    status: 'in-progress',
    files: ['README.md', 'notes.md'],
    fileTexts: [
      { file: 'README.md', text: '# 向量检索\n向量方案对比一\n向量方案对比二\n向量方案对比三\n' },
      { file: 'notes.md', text: '实测延迟降低。\n' },
    ],
  })
  assert.ok(matchedAcrossFields !== undefined && matchedAcrossFields.score > 0)
  assert.equal(matchedAcrossFields.matches.length, 3)
  assert.ok(matchedAcrossFields.matches.some(m => m.file === 'notes.md'))

  const metadataOnly = evaluateRecordSearch({
    query: compileRecordQuery('in-progress'),
    name: '2026-12-29-meta',
    title: 'Meta record',
    status: 'in-progress',
    files: ['README.md'],
    fileTexts: [],
  })
  assert.ok(metadataOnly !== undefined && metadataOnly.score > 0)
  assert.deepEqual(metadataOnly.matches, [])
})
