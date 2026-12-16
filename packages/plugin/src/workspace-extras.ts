/**
 * Workspace-surface extras for the merged (local + remote) mode.
 *
 * The native sidebar has no slot for these two affordances:
 *   - the "Add workspace…" control is a single trigger (the directory-flow hole),
 *     so the fork hides it and offers an explicit local/remote pair instead;
 *   - a workspace group's menu (`{rename, delete}`) is hardcoded in ui-workspace.
 *
 * Both are therefore injected next to the native DOM, CLONING the native node so
 * the injected entries inherit the shipped styling and only their behavior and
 * label differ. Everything is best-effort: when the native markup changes the
 * observer simply finds nothing and the native UI keeps working unchanged.
 */

/** Same marker the merged follow puts on remote workspace titles. */
const REMOTE_TITLE_MARKER = '[云端] '

const ADD_WORKSPACE_LABELS = ['添加工作区', 'Add workspace']
/**
 * The same action on a menu/picker surface. The shipped string is
 * "添加工作区…", but that row is user-visible text which other locales and
 * harness versions phrase differently ("新工作区", "新建工作区", …), so match the
 * shape instead of one exact string.
 */
const ADD_WORKSPACE_MENU_LABELS = ['添加工作区…', 'Add workspace…']

function isAddWorkspaceLabel(label: string): boolean {
  if (ADD_WORKSPACE_MENU_LABELS.includes(label)) return true
  if (/^(添加|新建|新)\s*工作区[.…]?$/.test(label)) return true
  if (/^(Add|New)\s+workspace[.…]?$/i.test(label)) return true
  return false
}
const WORKSPACE_ARIA_PATTERNS = [/^工作区“(.+)”的操作$/, /^Workspace actions for (.+)$/]
const SYNC_ITEM_LABEL = '设定本地同步目录'
const LOCAL_ITEM_LABEL = '添加本地工作区'
const REMOTE_ITEM_LABEL = '添加远端工作区'

export interface WorkspaceExtrasOptions {
  control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  /** Diagnostics sink: the host appends these to its ui-diag file. */
  diag: (event: string, data?: Record<string, unknown>) => void
}

interface RemoteStatusLike {
  mode?: string
  targetDeviceId?: string
  connectedTargetDeviceId?: string
  target?: { deviceId?: string }
}

function workspaceNameFromAria(label: string): string | undefined {
  for (const pattern of WORKSPACE_ARIA_PATTERNS) {
    const match = label.match(pattern)
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

function isRemoteWorkspace(name: string): boolean {
  return name.startsWith(REMOTE_TITLE_MARKER)
}

function mountDialog(build: (close: () => void) => HTMLElement): void {
  const overlay = document.createElement('div')
  overlay.className = 'dshWsExtOverlay'
  const close = (): void => { overlay.remove() }
  overlay.append(build(close))
  overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) close() })
  document.body.append(overlay)
}

function fieldRow(label: string, value: string): { row: HTMLElement; input: HTMLInputElement } {
  const row = document.createElement('label')
  row.className = 'dshWsExtField'
  const caption = document.createElement('span')
  caption.textContent = label
  const input = document.createElement('input')
  input.type = 'text'
  input.value = value
  input.spellcheck = false
  row.append(caption, input)
  return { row, input }
}

/**
 * Install the extras. Returns a disposer that removes every injected node,
 * listener and style.
 */
export function installWorkspaceExtras(options: WorkspaceExtrasOptions): () => void {
  const { control, diag } = options
  // Minimal/non-browser test hosts stub only the DOM pieces the core client
  // touches. The extras are best-effort: when the surface is unavailable the
  // native UI must keep working unchanged.
  if (
    typeof document === 'undefined' || typeof window === 'undefined' || typeof MutationObserver === 'undefined'
    || document.body === undefined || document.head === undefined
    || typeof document.createElement !== 'function' || typeof document.querySelector !== 'function'
    || typeof document.querySelectorAll !== 'function' || typeof document.head.append !== 'function'
    || typeof document.body.append !== 'function'
  ) return () => {}
  const disposers: Array<() => void> = []
  const injected = new Set<HTMLElement>()

  const style = document.createElement('style')
  style.dataset.pluginCss = 'dsh-remote-workspace-extras'
  style.textContent = [
    '.dshWsExtOverlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.32)}',
    '.dshWsExtDialog{box-sizing:border-box;width:min(520px,calc(100vw - 32px));display:flex;flex-direction:column;gap:14px;padding:18px;border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 12px 40px rgba(0,0,0,.28)}',
    '.dshWsExtDialog h2{margin:0;font-size:14px}',
    '.dshWsExtDialog p{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
    '.dshWsExtField{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dshWsExtField input{box-sizing:border-box;width:100%;height:32px;padding:0 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit}',
    '.dshWsExtActions{display:flex;justify-content:flex-end;gap:8px}',
    '.dshWsExtActions button{height:30px;padding:0 14px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:inherit;font:inherit;cursor:pointer}',
    '.dshWsExtActions button.isPrimary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:#fff}',
    '.dshWsExtActions button:disabled{opacity:.5;cursor:default}',
    '.dshWsExtBrowse{align-self:flex-start;height:28px;padding:0 12px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}',
    '.dshWsExtError{margin:0;font-size:12px;color:var(--dsw-alias-state-danger-primary)}',
    '.dshWsExtOk{margin:0;font-size:12px;color:var(--dsw-alias-state-success-primary)}',
    '.dshRemoteSidebarEntry.isWide .dshRemoteModeButton.dshRemoteModeButton{padding-right:96px}',
    '.dshWsExtRefresh{position:absolute;top:50%;right:56px;transform:translateY(-50%);z-index:1;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}',
    '.dshWsExtRefresh:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}',
    // Compact entry (account row): the row already holds the native Settings/
    // account trigger. Keep Refresh and Exit in flow beside a shrinking label
    // instead of reserving 96px and floating Refresh over the neighbours.
    '.dshRemoteSidebarEntry.isWide.isAccountRow .dshRemoteModeButton.dshRemoteModeButton{padding:0 4px;gap:4px;height:32px;min-height:32px}',
    '.dshRemoteSidebarEntry.isWide.isAccountRow .dshRemoteComputerIcon{margin-inline-start:0}',
    '.dshRemoteSidebarEntry.isAccountRow{display:flex;align-items:center;gap:2px;width:auto;max-width:100%;min-width:0;height:32px}',
    '.dshRemoteSidebarEntry.isAccountRow .dshRemoteSidebarLabel{max-width:none}',
    '.dshRemoteSidebarEntry.isAccountRow .dshRemoteExitLink{flex:0 0 auto;min-width:0;width:auto;height:32px;padding:0 4px;font-size:12px;line-height:18px}',
    '.dshRemoteSidebarEntry.isAccountRow .dshWsExtRefresh{position:static;transform:none;flex:0 0 auto;height:32px;padding:0 4px;font-size:12px;line-height:18px;white-space:nowrap}',
  ].join('')
  document.head.append(style)
  disposers.push(() => style.remove())

  const targetDeviceId = async (): Promise<string | undefined> => {
    const status = await control<RemoteStatusLike>('status').catch(() => undefined)
    return status?.targetDeviceId ?? status?.connectedTargetDeviceId ?? status?.target?.deviceId
  }

  /** 「设定本地同步目录」: writes THIS machine's binding through the host. */
  const openSyncDialog = (workspaceName: string): void => {
    const name = workspaceName.startsWith(REMOTE_TITLE_MARKER) ? workspaceName.slice(REMOTE_TITLE_MARKER.length) : workspaceName
    const suggested = `D:\\dsh-sync\\${name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'workspace'}`
    mountDialog((close) => {
      const dialog = document.createElement('div')
      dialog.className = 'dshWsExtDialog'
      const title = document.createElement('h2')
      title.textContent = `设定本地同步目录 — ${name}`
      const hint = document.createElement('p')
      hint.textContent = '这个远端工作区的内容会自动同步到本机目录；在本机目录里放的文件也会自动回传到远端工作区。'
      const { row, input } = fieldRow('本机目录（这台电脑上）', suggested)
      const browse = document.createElement('button')
      browse.type = 'button'
      browse.className = 'dshWsExtBrowse'
      browse.textContent = '选择文件夹…'
      browse.addEventListener('click', () => {
        browse.disabled = true
        void control<{ path?: string | null }>('directory.pick', {})
          .then((picked) => {
            const value = picked?.path
            if (typeof value === 'string' && value !== '') input.value = value
          })
          .catch((reason: unknown) => { error.textContent = String((reason as Error)?.message ?? reason) })
          .finally(() => { browse.disabled = false })
      })
      const error = document.createElement('p')
      error.className = 'dshWsExtError'
      const ok = document.createElement('p')
      ok.className = 'dshWsExtOk'
      const actions = document.createElement('div')
      actions.className = 'dshWsExtActions'
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.textContent = '取消'
      cancel.addEventListener('click', close)
      const commit = document.createElement('button')
      commit.type = 'button'
      commit.className = 'isPrimary'
      commit.textContent = '开始同步'
      commit.addEventListener('click', () => {
        const localPath = input.value.trim()
        if (localPath === '') { error.textContent = '请填写本机目录'; return }
        commit.disabled = true
        cancel.disabled = true
        error.textContent = ''
        void control<{ ok?: boolean; text?: string }>('sync.bind', { workspaceTitle: name, localPath })
          .then((result) => {
            diag('sync.bind', { workspace: name, ok: result?.ok !== false })
            if (result?.ok === false) { error.textContent = result.text ?? '绑定失败'; commit.disabled = false; cancel.disabled = false; return }
            ok.textContent = result?.text ?? '已绑定，稍后开始同步'
            commit.textContent = '完成'
            commit.disabled = false
            commit.onclick = close
          })
          .catch((reason: unknown) => {
            diag('sync.bind.error', { message: String((reason as Error)?.message ?? reason) })
            error.textContent = String((reason as Error)?.message ?? reason)
            commit.disabled = false
            cancel.disabled = false
          })
      })
      actions.append(cancel, commit)
      // Fork S7: show what this machine is ALREADY bound to, instead of a guessed default.
      void control<{ bound?: boolean; localPath?: string }>('sync.binding', { workspaceTitle: name })
        .then((info) => {
          if (info?.bound === true && typeof info.localPath === 'string' && info.localPath !== '') {
            input.value = info.localPath
            hint.textContent = `已绑定到 ${info.localPath}（改动后点「开始同步」即更新）`
          }
        })
        .catch(() => undefined)
      dialog.append(title, hint, row, browse, error, ok, actions)
      setTimeout(() => input.focus(), 0)
      return dialog
    })
  }

  /** 「添加远端工作区」: registers an absolute remote directory as a workspace. */
  const openRemoteWorkspaceDialog = (): void => {
    mountDialog((close) => {
      const dialog = document.createElement('div')
      dialog.className = 'dshWsExtDialog'
      const title = document.createElement('h2')
      title.textContent = '添加远端工作区'
      const hint = document.createElement('p')
      hint.textContent = '填写远端主机上的绝对路径（例如 /data/projects/xxx），远端会以它作为工作区打开。'
      const { row, input } = fieldRow('远端绝对路径', '')
      const error = document.createElement('p')
      error.className = 'dshWsExtError'
      const actions = document.createElement('div')
      actions.className = 'dshWsExtActions'
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.textContent = '取消'
      cancel.addEventListener('click', close)
      const commit = document.createElement('button')
      commit.type = 'button'
      commit.className = 'isPrimary'
      commit.textContent = '打开'
      commit.addEventListener('click', () => {
        const path = input.value.trim()
        if (path === '') { error.textContent = '请填写远端路径'; return }
        commit.disabled = true
        void targetDeviceId()
          .then((deviceId) => {
            if (deviceId === undefined) throw new Error('尚未连接远端主机')
            return control('workspace.open', { targetDeviceId: deviceId, path })
          })
          .then(() => { diag('workspace.open.remote', { path }); close() })
          .catch((reason: unknown) => {
            diag('workspace.open.remote.error', { message: String((reason as Error)?.message ?? reason) })
            error.textContent = String((reason as Error)?.message ?? reason)
            commit.disabled = false
          })
      })
      actions.append(cancel, commit)
      dialog.append(title, hint, row, error, actions)
      setTimeout(() => input.focus(), 0)
      return dialog
    })
  }

  /**
   * Two visible entries instead of one indistinguishable icon: the native
   * trigger ADDS A LOCAL WORKSPACE, so it is renamed to say so and stays in
   * place; the remote entry is a clone with a different icon (a cloud, not a
   * plus) so the pair is obvious at a glance. The native menu surface ("添加工作区…")
   * gets the same treatment with text labels.
   */
  const enhanceAddButtons = (): void => {
    for (const label of ADD_WORKSPACE_LABELS) {
      const native = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
      if (native === null || native.dataset.dshWsExtEnhanced === '1') continue
      native.dataset.dshWsExtEnhanced = '1'
      native.setAttribute('aria-label', LOCAL_ITEM_LABEL)
      native.setAttribute('title', LOCAL_ITEM_LABEL)
      const remoteButton = native.cloneNode(true) as HTMLButtonElement
      remoteButton.removeAttribute('data-dsh-ws-ext-enhanced')
      remoteButton.dataset.dshWsExt = 'remote'
      remoteButton.setAttribute('aria-label', REMOTE_ITEM_LABEL)
      remoteButton.setAttribute('title', REMOTE_ITEM_LABEL)
      const svg = remoteButton.querySelector('svg')
      if (svg !== null) {
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.innerHTML = '<path d="M4.6 12.5h6.9a2.9 2.9 0 0 0 .3-5.78A4.2 4.2 0 0 0 3.9 5.6 2.6 2.6 0 0 0 4.6 12.5Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
      }
      remoteButton.addEventListener('click', (event) => { event.preventDefault(); openRemoteWorkspaceDialog() })
      native.after(remoteButton)
      injected.add(remoteButton)
      diag('addButtons.injected', { label, mode: 'local+remote', svgReplaced: svg !== null })
    }
    // The menu/picker surface renders text rows rather than icon buttons. Its
    // label is locale- and version-dependent, so match on the shape AND report
    // every label seen: a wrong guess then shows up as data, not a silent miss.
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    if (rows.length > 0) {
      diag('addMenu.probe', { labels: rows.map((row) => (row.textContent ?? '').trim().slice(0, 40)).slice(0, 14) })
    }
    for (const row of rows) {
      if (row.dataset.dshWsExtAddEnhanced === '1') continue
      const label = (row.textContent ?? '').trim()
      if (!isAddWorkspaceLabel(label)) continue
      row.dataset.dshWsExtAddEnhanced = '1'
      row.textContent = LOCAL_ITEM_LABEL
      const remoteRow = row.cloneNode(true) as HTMLElement
      remoteRow.removeAttribute('data-dsh-ws-ext-add-enhanced')
      remoteRow.textContent = REMOTE_ITEM_LABEL
      remoteRow.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        openRemoteWorkspaceDialog()
      })
      row.after(remoteRow)
      injected.add(remoteRow)
      diag('addMenuRows.injected', { matched: label })
    }
  }

  /** Append the sync entry inside an already-open native workspace menu. */
  const injectSyncItem = (workspaceName: string): void => {
    if (!isRemoteWorkspace(workspaceName)) return
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    if (items.length === 0 || items.some((item) => item.dataset.dshWsExtSync === '1')) return
    const template = items[items.length - 1]!
    const parent = template.parentElement
    if (parent === null) return
    const item = template.cloneNode(true) as HTMLElement
    item.dataset.dshWsExtSync = '1'
    item.textContent = SYNC_ITEM_LABEL
    item.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      // Dismiss the native menu first: it closes on pointer leave / escape.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      document.body.click()
      openSyncDialog(workspaceName)
    })
    parent.append(item)
    injected.add(item)
    diag('syncItem.injected', { workspace: workspaceName })
  }

  const onCaptureClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null
    const button = target?.closest?.('button[aria-label]') as HTMLElement | null
    if (button === null || button === undefined) return
    const name = workspaceNameFromAria(button.getAttribute('aria-label') ?? '')
    if (name === undefined) return
    // The native menu renders immediately after this click.
    setTimeout(() => injectSyncItem(name), 0)
  }
  document.addEventListener('click', onCaptureClick, true)
  disposers.push(() => document.removeEventListener('click', onCaptureClick, true))

  /**
   * Local refresh: the merged view can lose its stream after a sleep/network
   * flicker; one click reloads the page and re-pulls every stream from the Host.
   */
  const ensureRefreshButton = (): void => {
    const entry = document.querySelector<HTMLElement>('.dshRemoteSidebarEntry')
    if (entry === null || entry.dataset.dshWsExtRefresh === '1') return
    entry.dataset.dshWsExtRefresh = '1'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'dshWsExtRefresh'
    button.textContent = '刷新'
    button.title = '重新加载界面：远端工作区与会话会重新拉取'
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      diag('refresh.clicked')
      window.location.reload()
    })
    entry.append(button)
    injected.add(button)
    diag('refreshButton.injected')
  }

  const observer = new MutationObserver(() => { enhanceAddButtons(); ensureRefreshButton() })
  observer.observe(document.body, { childList: true, subtree: true })
  disposers.push(() => observer.disconnect())
  enhanceAddButtons()
  ensureRefreshButton()
  diag('extras.installed')

  return () => {
    for (const dispose of disposers.reverse()) dispose()
    for (const node of injected) node.remove()
    injected.clear()
  }
}
