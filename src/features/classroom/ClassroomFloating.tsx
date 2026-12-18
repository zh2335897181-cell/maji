import { useEffect, useState } from 'react';
import { Maximize2, X } from 'lucide-react';
import type { ClassroomFloatingSnapshot } from '../../lib/classroom';
import styles from './floating.module.css';

export function ClassroomFloating() {
  const [data, setData] = useState<ClassroomFloatingSnapshot>({ title: '课堂问答', state: 'starting' });
  const [error, setError] = useState('');
  useEffect(() => {
    let mounted = true;
    let pending = false;
    const poll = async () => {
      if (pending || !window.maji?.classroom) return;
      pending = true;
      try {
        const next = await window.maji.classroom.floating();
        if (mounted) {
          setData(next);
          setError('');
        }
      } catch {
        if (mounted) setError('暂时无法读取课堂回答');
      } finally {
        pending = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1200);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, []);

  return (
    <section className={styles.window}>
      <header className={styles.header}>
        <strong title={data.title}>课堂问答</strong>
        <button aria-label="恢复主窗口" onClick={() => void window.maji?.classroom?.restoreMain()}><Maximize2 size={15} /></button>
        <button aria-label="隐藏悬浮窗" onClick={() => void window.maji?.classroom?.hideFloating()}><X size={16} /></button>
      </header>
      <div className={styles.content}>
        {error ? <p role="alert">{error}</p> : data.answer
          ? <p className={styles.points} style={{whiteSpace:'pre-wrap'}}>{data.answer}</p>
          : <p>等待老师提问…</p>}
      </div>
    </section>
  );
}
