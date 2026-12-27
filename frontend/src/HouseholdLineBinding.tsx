import { useEffect, useId, useRef, useState } from 'react';
import { useHouseholdScope } from './householdScope';

const copyFailedMessage = '無法自動複製，請手動複製。';

const checkIcon = <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2"
  strokeLinecap="round" strokeLinejoin="round"><path d="M3 8.5l3.2 3L13 4.5" /></svg>;

export default function HouseholdLineBinding({ householdId, householdName }: {
  householdId: string;
  householdName: string;
}) {
  const [command, setCommand] = useState('');
  const [generating, setGenerating] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [liveMessage, setLiveMessage] = useState('');
  const commandId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const copiedTimer = useRef<number>(undefined);
  const announceTimer = useRef<number>(undefined);
  // Bumped whenever the shown command is replaced or the page is left, so a copy still waiting
  // on the clipboard can tell its result no longer applies.
  const generation = useRef(0);
  const scope = useHouseholdScope();

  function clearTimers() {
    window.clearTimeout(copiedTimer.current);
    window.clearTimeout(announceTimer.current);
  }

  useEffect(() => () => {
    generation.current++;
    clearTimers();
  }, []);

  // Empty the live region first so repeating the same message is announced again.
  function announce(text: string) {
    window.clearTimeout(announceTimer.current);
    setLiveMessage('');
    announceTimer.current = window.setTimeout(() => setLiveMessage(text), 50);
  }

  async function generate() {
    // A blocking write (§互斥): the POST is not aborted by leaving, so it holds the page until it is answered. Switching
    // households waits meanwhile; only an MCP token being generated may be cut short (§其他掛載邊界).
    const release = scope.begin();
    if (!release) return;
    generation.current++;
    clearTimers();
    setCopyState('idle');
    setLiveMessage('');
    setGenerating(true);
    setCommand('');
    setFailed(false);
    try {
      const response = await scope.fetch(`/api/households/${householdId}/line-binding`, { method: 'POST' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result: { command: string } = await response.json();
      setCommand(result.command);
    } catch {
      setFailed(true);
    } finally {
      release();
      setGenerating(false);
    }
  }

  async function copyCommand(button: HTMLButtonElement) {
    const input = inputRef.current!;
    const copyGeneration = generation.current;
    window.clearTimeout(copiedTimer.current);
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        copied = true;
      }
    } catch {
      // Refused or unavailable: fall back to copying the selected field below.
    }
    if (generation.current !== copyGeneration) return;
    if (!copied) {
      try {
        input.focus();
        input.select();
        copied = document.execCommand('copy');
      } catch {
        // Unsupported: the field stays selected for manual copying.
      }
    }
    if (copied) {
      // The fallback had to focus the field to select it; success keeps focus on the button.
      button.focus();
      setCopyState('copied');
      announce('已複製 LINE 綁定指令');
      copiedTimer.current = window.setTimeout(() => setCopyState('idle'), 3000);
    } else {
      setCopyState('failed');
      input.focus();
      input.select();
      announce(copyFailedMessage);
    }
  }

  return <div className="stack">
    <p>將 LINE 綁定到「{householdName}」後，到期查詢與提醒都會使用這個家庭。</p>
    <button className="secondary" onClick={() => void generate()} disabled={generating || scope.locked}>產生 LINE 綁定指令</button>
    {failed && <p role="alert">無法產生 LINE 綁定指令，請再試一次。</p>}
    {command && <div className="stack">
      <p>請在 10 分鐘內將這段指令私訊給鮮日子 LINE 官方帳號。</p>
      <div className="line-command">
        <label htmlFor={commandId}>LINE 綁定指令
          <input id={commandId} ref={inputRef} value={command} readOnly />
        </label>
        <button type="button" className={'secondary copy-btn' + (copyState === 'copied' ? ' is-copied' : '')}
          aria-label="複製 LINE 綁定指令" onClick={(event) => void copyCommand(event.currentTarget)}>
          <span className="copy-sizer" aria-hidden="true">{checkIcon}已複製</span>
          <span className="copy-label" aria-hidden="true">{copyState === 'copied' ? <>{checkIcon}已複製</> : '複製'}</span>
        </button>
      </div>
      {copyState === 'failed' && <p className="line-copy-status is-error">{copyFailedMessage}</p>}
    </div>}
    <p className="sr-only" aria-live="polite">{liveMessage}</p>
  </div>;
}
