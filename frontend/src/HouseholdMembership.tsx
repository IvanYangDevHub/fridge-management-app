import { useState } from 'react';
import { appFetch } from './network';

type Member = { userId: string; email: string; role: 'owner' | 'member' };
type MembershipChange = {
  path: string;
  method: 'DELETE' | 'POST';
  label: string;
  prompt: string;
  onSuccess: () => void;
};

export default function HouseholdMembership({ householdId, householdName, role, onRemove, onTransfer }: {
  householdId: string;
  householdName: string;
  role: Member['role'];
  onRemove: (id: string) => void;
  onTransfer: (id: string) => void;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [confirmation, setConfirmation] = useState<MembershipChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const householdPath = '/api/households/' + householdId;
  const path = householdPath + '/members';

  async function loadMembers() {
    setBusy(true);
    setError('');
    try {
      const response = await appFetch(path);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      setMembers(await response.json() as Member[]);
    } catch {
      setError('無法載入家庭成員，請再試一次。');
    } finally {
      setBusy(false);
    }
  }

  async function apply(change: MembershipChange) {
    setBusy(true);
    setError('');
    try {
      const response = await appFetch(change.path, { method: change.method });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      setConfirmation(null);
      change.onSuccess();
    } catch {
      setError('無法' + change.label + '，請再試一次。');
    } finally {
      setBusy(false);
    }
  }

  function choose(change: MembershipChange) {
    setError('');
    setConfirmation(change);
  }

  return <div className="stack">
    {role === 'owner'
      ? <div className="item-actions">
        <button className="secondary" disabled={busy} onClick={() => void loadMembers()}>管理家庭成員</button>
        <button className="secondary" disabled={busy} onClick={() => choose({
          path: householdPath + '?confirm=true',
          method: 'DELETE',
          label: '刪除家庭',
          prompt: '刪除「' + householdName + '」會移除線上家庭資料及所有成員的存取權。資料在受管資料庫的備份保留期內仍可能留在備份中。',
          onSuccess: () => onRemove(householdId),
        })}>刪除家庭</button>
      </div>
      : <button className="secondary" disabled={busy} onClick={() => choose({
        path: path + '/me',
        method: 'DELETE',
        label: '退出家庭',
        prompt: '退出後將失去此家庭的存取權，已新增的食材與採買項目會保留。',
        onSuccess: () => onRemove(householdId),
      })}>退出家庭</button>}
    {role === 'owner' && members !== null && <ul>
      {members.map((member) => <li className="item member-row" key={member.userId}>
        <strong>{member.email}</strong>
        {member.role === 'owner' ? <span>擁有者</span> : <div className="member-actions">
          <button className="secondary" disabled={busy} onClick={() => choose({
            path: path + '/' + member.userId,
            method: 'DELETE',
            label: '移除成員',
            prompt: '要移除 ' + member.email + ' 的家庭存取權嗎？',
            onSuccess: () => setMembers((current) => current!.filter((entry) => entry.userId !== member.userId)),
          })}>移除成員</button>
          <button className="secondary" disabled={busy} onClick={() => choose({
            path: path + '/' + member.userId + '/transfer',
            method: 'POST',
            label: '轉移擁有權',
            prompt: '要將擁有權轉移給 ' + member.email + ' 嗎？轉移後你將成為一般成員。',
            onSuccess: () => onTransfer(householdId),
          })}>轉移擁有權</button>
        </div>}
      </li>)}
    </ul>}
    {confirmation && <div className="confirm-block">
      <p>{confirmation.prompt}</p>
      <div className="confirm-actions">
        <button className="primary" disabled={busy} onClick={() => void apply(confirmation)}>確認{confirmation.label}</button>
        <button className="secondary" disabled={busy} onClick={() => {
          setConfirmation(null);
          setError('');
        }}>取消</button>
      </div>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
