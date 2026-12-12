import { useMemo, useRef, useState } from 'react'
import {
  HID,
  describeKeyboardReport,
  encodeKeyboardReport,
  type Modifier,
} from './hid/keyboard'
import { FN_HIDUTIL_COMMAND, MAC_PRESETS, type Assignment } from './hid/presets'
import { FrameParser } from './protocol/frame'
import { SerialTransport } from './protocol/serialTransport'
import {
  STANDARD_KEYBOARD_FUNCTION_TYPE,
  TOUCHFISH_CONTROLS,
  TOUCHFISH_LAYER,
  buildIdentityRequest,
  buildKeyAssignmentPacket,
  buildStandardKeyQuery,
  parseIdentityResponse,
  parseStandardKeyResponse,
  toHex,
  type DeviceIdentity,
} from './protocol/touchfish'

type Tab = 'keyboard' | 'mac' | 'custom'

type LogEntry = {
  direction: 'TX' | 'RX' | 'INFO'
  message: string
}

const FUNCTION_KEYS = Array.from({ length: 24 }, (_, index) => ({
  label: `F${index + 1}`,
  usage: index < 12 ? HID.F1 + index : HID.F13 + (index - 12),
}))

const LETTER_KEYS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) => ({
  label: letter,
  usage: HID[letter as keyof typeof HID] as number,
}))

const NUMBER_KEYS = [
  ['1', HID.Digit1], ['2', HID.Digit2], ['3', HID.Digit3], ['4', HID.Digit4], ['5', HID.Digit5],
  ['6', HID.Digit6], ['7', HID.Digit7], ['8', HID.Digit8], ['9', HID.Digit9], ['0', HID.Digit0],
] as const

const COMMON_KEYS = [
  ['Esc', HID.Escape],
  ['Tab', HID.Tab],
  ['Enter', HID.Enter],
  ['Space', HID.Space],
  ['Backspace', HID.Backspace],
  ['Delete', HID.Delete],
  ['Insert', HID.Insert],
  ['Home', HID.Home],
  ['End', HID.End],
  ['Page Up', HID.PageUp],
  ['Page Down', HID.PageDown],
  ['←', HID.ArrowLeft],
  ['↓', HID.ArrowDown],
  ['↑', HID.ArrowUp],
  ['→', HID.ArrowRight],
] as const

const PUNCTUATION_KEYS = [
  ['-', HID.Minus],
  ['=', HID.Equal],
  ['[', HID.BracketLeft],
  [']', HID.BracketRight],
  ['\\', HID.Backslash],
  [';', HID.Semicolon],
  ["'", HID.Quote],
  ['`', HID.Grave],
  [',', HID.Comma],
  ['.', HID.Period],
  ['/', HID.Slash],
] as const

function makeKeyAssignment(label: string, usage: number): Assignment {
  return { id: `key-${usage}`, name: label, keys: [usage], modifiers: [] }
}

function formatModifiers(modifiers: readonly Modifier[]): string {
  const glyph: Record<Modifier, string> = {
    control: '⌃',
    shift: '⇧',
    option: '⌥',
    command: '⌘',
  }
  return modifiers.map((modifier) => glyph[modifier]).join('')
}

function reportsEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function assignmentLabelFromReport(report: Uint8Array): string {
  const preset = MAC_PRESETS.find((candidate) =>
    reportsEqual(report, encodeKeyboardReport(candidate.keys, candidate.modifiers)),
  )
  if (preset && !preset.requiresFnMapping) return preset.name
  return describeKeyboardReport(report)
}

function controlLabel(index: number): string {
  return TOUCHFISH_CONTROLS.find((control) => control.index === index)?.label ?? `Control ${index}`
}

const delay = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds))

export default function App() {
  const transportRef = useRef<SerialTransport | null>(null)
  const parserRef = useRef(new FrameParser())
  const [connected, setConnected] = useState(false)
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null)
  const [selectedControl, setSelectedControl] = useState(1)
  const [drafts, setDrafts] = useState<Record<number, Assignment | undefined>>({})
  const pending = drafts[selectedControl]
  const setPending = (value?: Assignment) => setDrafts(old => ({ ...old, [selectedControl]: value }))
  const [writing, setWriting] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [deviceAssignments, setDeviceAssignments] = useState<Record<number, string>>({})
  const [readingAssignments, setReadingAssignments] = useState(false)
  const [tab, setTab] = useState<Tab>('keyboard')
  const [status, setStatus] = useState('尚未连接设备')
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [customModifiers, setCustomModifiers] = useState<Modifier[]>(['command'])
  const [customUsage, setCustomUsage] = useState<number>(HID.C)

  const serialSupported = SerialTransport.isSupported()

  const customOptions = useMemo(
    () => [
      ...LETTER_KEYS,
      ...NUMBER_KEYS.map(([label, usage]) => ({ label, usage })),
      ...PUNCTUATION_KEYS.map(([label, usage]) => ({ label, usage })),
      ...FUNCTION_KEYS,
    ],
    [],
  )

  const appendLog = (entry: LogEntry) => {
    setLogs((current) => [...current.slice(-119), entry])
  }

  const refreshAssignments = async (transport = transportRef.current) => {
    if (!transport) return
    setReadingAssignments(true)
    setDeviceAssignments({})
    setStatus('正在读取设备现有的标准键盘配置…')

    try {
      for (const control of TOUCHFISH_CONTROLS) {
        const query = buildStandardKeyQuery(TOUCHFISH_LAYER, control.index)
        appendLog({ direction: 'TX', message: `${toHex(query)}  // read ${control.label}` })
        await transport.write(query)
        await delay(35)
      }
      await delay(250)
      if (transport === transportRef.current) setStatus('已连接 · EM-TouchFish II')
    } catch (error) {
      if (transport === transportRef.current) setStatus(`读取配置失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setReadingAssignments(false)
    }
  }

  const handleIncoming = (chunk: Uint8Array) => {
    appendLog({ direction: 'RX', message: toHex(chunk) })
    const result = parserRef.current.push(chunk)
    if (result.invalidFrames || result.discardedBytes) {
      appendLog({
        direction: 'INFO',
        message: `parser: discarded=${result.discardedBytes}, invalid=${result.invalidFrames}`,
      })
    }

    for (const frame of result.frames) {
      const device = parseIdentityResponse(frame)
      if (device) {
        setIdentity(device)
        setStatus(device.supported ? `已识别：${device.modelName}，正在读取现有配置…` : `检测到未验证设备：${device.modelName}`)
        if (device.supported) void refreshAssignments(transportRef.current)
        continue
      }

      const standardRead = parseStandardKeyResponse(frame)
      if (standardRead && standardRead.layer === TOUCHFISH_LAYER) {
        let label: string
        if (standardRead.functionType === 0) {
          label = '未设置'
        } else if (standardRead.functionType === STANDARD_KEYBOARD_FUNCTION_TYPE) {
          label = assignmentLabelFromReport(standardRead.report)
        } else {
          label = `其他官方功能（类型 ${standardRead.functionType}）`
        }

        setDeviceAssignments((current) => ({ ...current, [standardRead.controlIndex]: label }))
        appendLog({
          direction: 'INFO',
          message: `read ${controlLabel(standardRead.controlIndex)} => ${label}`,
        })
      }
    }
  }

  const connect = async () => {
    setConnecting(true)
    try {
      const transport = new SerialTransport()
      transport.onData = handleIncoming
      transport.onError = (error) => {
        appendLog({ direction: 'INFO', message: `serial error: ${String(error)}` })
        setStatus('串口读取发生错误')
      }
      transport.onDisconnected = () => {
        transportRef.current = null
        setConnected(false)
        setIdentity(null)
        setDeviceAssignments({})
        setStatus('设备连接已断开')
      }
      await transport.connect()
      transportRef.current = transport
      parserRef.current.reset()
      setConnected(true)
      setIdentity(null)
      setDeviceAssignments({})
      setStatus('已连接，正在识别设备…写入功能暂时锁定。')

      const request = buildIdentityRequest()
      appendLog({ direction: 'TX', message: toHex(request) })
      await transport.write(request)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setConnecting(false)
    }
  }

  const disconnect = async () => {
    try {
      await transportRef.current?.disconnect()
    } finally {
      transportRef.current = null
      setConnected(false)
      setIdentity(null)
      setDeviceAssignments({})
      setStatus('尚未连接设备')
    }
  }

  const writePending = async () => {
    if (writing || readingAssignments || !connected || !pending || !transportRef.current) return
    if (!identity?.supported) {
      setStatus(
        identity
          ? '当前设备不是已验证的 EM-TouchFish II，已阻止写入。'
          : '设备身份尚未确认，已阻止写入。请等待识别出 EM-TouchFish II。',
      )
      return
    }

    try {
      setWriting(true)
      const packet = buildKeyAssignmentPacket(selectedControl, pending.keys, pending.modifiers)
      appendLog({ direction: 'TX', message: `${toHex(packet)}  // write ${controlLabel(selectedControl)}` })
      const transport = transportRef.current
      await transport.write(packet)
      if (transportRef.current !== transport) return
      setDeviceAssignments(current => ({ ...current, [selectedControl]: '待刷新' }))
      setPending()
      setStatus(`${controlLabel(selectedControl)} 的写入指令已发送：${pending.name}`)
    } catch (error) {
      setStatus(`写入失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setWriting(false)
    }
  }

  const toggleModifier = (modifier: Modifier) => {
    setCustomModifiers((current) =>
      current.includes(modifier) ? current.filter((item) => item !== modifier) : [...current, modifier],
    )
  }

  const useCustomShortcut = () => {
    const option = customOptions.find((item) => item.usage === customUsage)
    const keyLabel = option?.label ?? `0x${customUsage.toString(16)}`
    setPending({
      id: 'custom',
      name: `${formatModifiers(customModifiers)}${keyLabel}`,
      description: '自定义组合键',
      keys: [customUsage],
      modifiers: customModifiers,
    })
  }

  const assignmentFor = (index: number) =>
    deviceAssignments[index] ?? (readingAssignments ? '读取中…' : '未读取')

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>TouchFish <span>扩展配置器</span></h1>
          <p>ELEKSMAKER TF05 &nbsp; / &nbsp; EM-TouchFish II</p>
        </div>
        <div className="topbar-actions">
          <a className="secondary-button" href="https://key.eleksmaker.com/" target="_blank" rel="noreferrer">
            官方配置器 ↗
          </a>
          {connected && identity?.supported && (
            <button className="secondary-button" onClick={() => void refreshAssignments()} disabled={readingAssignments || writing}>
              {readingAssignments ? '读取中…' : '刷新配置'}
            </button>
          )}
          {connected ? (
            <button className="secondary-button" disabled={writing} onClick={disconnect}>断开设备</button>
          ) : (
            <button className="primary-button" onClick={connect} disabled={!serialSupported || connecting}>{connecting ? '连接中…' : '连接设备'}</button>
          )}
        </div>
      </header>

      {!serialSupported && (
        <div className="warning-banner">当前浏览器不支持 Web Serial，请使用最新版 Chrome 或 Edge。</div>
      )}

      <main className="workspace">
        <section className="device">
          <div className="status-line" role="status">
            <i className={identity?.supported ? 'online' : ''} />
            {status} {identity && <small>Model {identity.modelId}</small>}
          </div>
          <div className="ds-model">
            <div className="ds-pad">
              <div className="ds-bed">
                {[1, 2, 6, 3, 4, 5].map(index => {
                  const wheel = index === 6
                  const label = connected ? assignmentFor(index) : drafts[index]?.name ?? ['', 'F13', 'F14', '⌘ C', '⌘ V', '▶'][index]
                  return (
                    <button key={index}
                      className={wheel ? 'ds-wheel' : index === 5 ? 'ds-key ds-action' : 'ds-key'}
                      aria-label={controlLabel(index)}
                      data-draft={drafts[index] ? true : undefined}
                      aria-pressed={selectedControl === index}
                      title={controlLabel(index) + ' · ' + assignmentFor(index)}
                      onClick={() => setSelectedControl(index)}
                      onKeyDown={event => {
                        if (wheel && ['ArrowLeft', 'ArrowRight'].includes(event.key))
                          setSelectedControl(event.key === 'ArrowLeft' ? 7 : 8)
                      }}
                      onWheel={event => {
                        if (wheel && event.deltaY) setSelectedControl(event.deltaY < 0 ? 7 : 8)
                      }}>
                      {wheel ? <span style={{ rotate: selectedControl === 7 ? '-55deg' : selectedControl === 8 ? '55deg' : '0deg' }} /> :
                        <span><b className={label.length > 4 ? 'long' : ''}>{label}</b></span>}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
          <div className="rotary-actions">
            {[7, 6, 8].map(index => (
              <button key={index} data-draft={drafts[index] ? true : undefined} aria-pressed={selectedControl === index}
                title={assignmentFor(index)} onClick={() => setSelectedControl(index)}>
                {index === 7 ? '↶ 左转' : index === 8 ? '右转 ↷' : '按下旋钮'}
                {connected && <small>{assignmentFor(index)}</small>}
              </button>
            ))}
          </div>
          {Object.values(drafts).some(Boolean) && <small className="draft-note">蓝点表示待写入{connected && '，键面显示设备读数'}</small>}
          <p>{connected ? '点击按键或旋钮选择要配置的位置' : '离线预览 · 键面为示例，连接后读取设备配置'}</p>
        </section>

        <section className="panel">
          <div className="heading">
            <h2>{controlLabel(selectedControl)}</h2>
            <span>当前配置　{assignmentFor(selectedControl)}</span>
          </div>
          <div className="tabs">
            <button className={tab === 'keyboard' ? 'active' : ''} onClick={() => setTab('keyboard')}>标准键盘</button>
            <button className={tab === 'mac' ? 'active' : ''} onClick={() => setTab('mac')}>Mac</button>
            <button className={tab === 'custom' ? 'active' : ''} onClick={() => setTab('custom')}>自定义组合键</button>
          </div>

          <fieldset key={tab} disabled={writing}>
            {tab === 'keyboard' && (
              <div className="picker-scroll">
                <h3>功能键</h3>
                <div className="key-picker function-picker">
                  {FUNCTION_KEYS.map(({ label, usage }) => (
                    <button key={label} aria-pressed={pending?.id === `key-${usage}`} onClick={() => setPending(makeKeyAssignment(label, usage))}>{label}</button>
                  ))}
                </div>

                <h3>常用按键</h3>
                <div className="key-picker">
                  {COMMON_KEYS.map(([label, usage]) => (
                    <button key={label} aria-pressed={pending?.id === `key-${usage}`} onClick={() => setPending(makeKeyAssignment(label, usage))}>{label}</button>
                  ))}
                </div>

                <h3>字母</h3>
                <div className="key-picker letters">
                  {LETTER_KEYS.map(({ label, usage }) => (
                    <button key={label} aria-pressed={pending?.id === `key-${usage}`} onClick={() => setPending(makeKeyAssignment(label, usage))}>{label}</button>
                  ))}
                </div>

                <h3>数字</h3>
                <div className="key-picker">
                  {NUMBER_KEYS.map(([label, usage]) => (
                    <button key={label} aria-pressed={pending?.id === `key-${usage}`} onClick={() => setPending(makeKeyAssignment(label, usage))}>{label}</button>
                  ))}
                </div>

                <h3>标点符号</h3>
                <div className="key-picker punctuation-picker">
                  {PUNCTUATION_KEYS.map(([label, usage]) => (
                    <button key={label} aria-pressed={pending?.id === `key-${usage}`} onClick={() => setPending(makeKeyAssignment(label, usage))}>{label}</button>
                  ))}
                </div>
              </div>
            )}

            {tab === 'mac' && (
              <div className="preset-grid">
                {MAC_PRESETS.map((preset) => (
                  <button key={preset.id} className="preset-card" aria-pressed={pending?.id === preset.id} onClick={() => setPending(preset)}>
                    <strong>{preset.name}</strong>
                    <span>{preset.description ?? describeKeyboardReport(encodeKeyboardReport(preset.keys, preset.modifiers))}</span>
                  </button>
                ))}
              </div>
            )}

            {tab === 'custom' && (
              <div className="custom-editor">
                <h3>修饰键</h3>
                <div className="modifier-row">
                  {(['control', 'shift', 'option', 'command'] as Modifier[]).map((modifier) => (
                    <button
                      key={modifier}
                      className={customModifiers.includes(modifier) ? 'active' : ''}
                      onClick={() => toggleModifier(modifier)}
                    >
                      {modifier === 'control' ? '⌃ Control' : modifier === 'shift' ? '⇧ Shift' : modifier === 'option' ? '⌥ Option' : '⌘ Command'}
                    </button>
                  ))}
                </div>
                <label className="select-label">
                  主键
                  <select value={customUsage} onChange={(event) => setCustomUsage(Number(event.target.value))}>
                    {customOptions.map((option) => (
                      <option key={`${option.label}-${option.usage}`} value={option.usage}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <button className="secondary-button" onClick={useCustomShortcut}>使用此组合键</button>
              </div>
            )}
          </fieldset>
          <div className="review">
            <div>待写入　<strong>{pending?.name ?? '请选择功能'}</strong>
              {pending && <button className="clear" disabled={writing} onClick={() => setPending()}>清除</button>}
            </div>
            <button className="primary-button"
              disabled={writing || readingAssignments || !connected || !pending || !identity?.supported}
              onClick={writePending}>
              {writing ? '发送中…' : `写入 ${controlLabel(selectedControl)}`}
            </button>
          </div>
          <small>{identity?.supported ? '发送后请刷新配置核对，此处仅确认指令已发送。' : '连接并识别为 EM-TouchFish II 后可写入。'}</small>
          {selectedControl >= 6 && <small>旋钮动作与编号的对应关系尚未实机验证。</small>}
          {(pending?.requiresFnMapping || deviceAssignments[selectedControl] === 'F20') && (
            <div className="fn-card">
              <strong>Fn / Globe 需要一次 macOS 映射</strong>
              <p>Fn / Globe 使用 F20。如需启用，请在终端执行以下命令。它会替换现有的 UserKeyMapping。</p>
              <code>{FN_HIDUTIL_COMMAND}</code>
              <button
                className="text-button"
                onClick={() => navigator.clipboard.writeText(FN_HIDUTIL_COMMAND)}
              >
                复制命令
              </button>
            </div>
          )}

        </section>
      </main>

      <details className="debug-panel">
        <summary>开发者 / Serial Debug</summary>
        <div className="debug-actions">
          <button className="text-button" onClick={() => setLogs([])}>清空日志</button>
        </div>
        <pre>{logs.length ? logs.map((entry) => `${entry.direction.padEnd(4)} ${entry.message}`).join('\n') : '暂无串口日志'}</pre>
      </details>

      <footer>
        <span>灯效、鼠标及触摸功能请使用官方配置器。</span>
        <a href="https://key.eleksmaker.com/" target="_blank" rel="noreferrer">前往 ELEKSMAKER 官方配置器 →</a>
      </footer>
    </div>
  )
}
