import { useEffect, useMemo, useState } from 'react';

const STORAGE_KEY = 'countly-data-v1';
const TOTAL_STORAGE_KEY = 'countly-total-v1';
const MESSAGE_KEY = 'countly-tap-message-v1';
const PROFILE_DB = 'countly-profile-v1';
const PROFILE_STORE = 'images';
const HISTORY_RESET_INTERVAL = 50000;
const freshData = () => ({ total: 0, events: [], nextHistoryReset: HISTORY_RESET_INTERVAL });

function openProfileDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('Image storage is not available.'));
    const request = indexedDB.open(PROFILE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(PROFILE_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readProfileImage() {
  const db = await openProfileDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(PROFILE_STORE, 'readonly').objectStore(PROFILE_STORE).get('profile');
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

async function saveProfileImage(image) {
  const db = await openProfileDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(PROFILE_STORE, 'readwrite');
    transaction.objectStore(PROFILE_STORE).put(image, 'profile');
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function prepareProfileImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
  if (typeof createImageBitmap !== 'function') return file;
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? file), 'image/webp', 0.82));
}

function todayKey() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function readTapMessage() {
  try {
    return localStorage.getItem(MESSAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function readData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    const savedTotal = localStorage.getItem(TOTAL_STORAGE_KEY);
    const snapshotTotal = savedTotal !== null && savedTotal !== '' ? Number(savedTotal) : null;
    const totalFromSnapshot = Number.isFinite(snapshotTotal) ? snapshotTotal : null;
    if (saved && Number.isFinite(saved.total) && Array.isArray(saved.events)) {
      // Keep the existing storage key and total, but collapse old per-tap
      // records into at most one increase and one decrease per day.
      const byDay = new Map();
      saved.events.forEach((event) => {
        if (!event || typeof event.date !== 'string' || !Number.isFinite(event.amount)) return;
        const day = byDay.get(event.date) ?? { plus: 0, minus: 0 };
        if (event.amount > 0) day.plus += event.amount;
        else if (event.amount < 0) day.minus += event.amount;
        byDay.set(event.date, day);
      });
      const total = totalFromSnapshot ?? saved.total;
      const rolledOverWhileSaving = totalFromSnapshot !== null
        && Number.isSafeInteger(saved.nextHistoryReset)
        && saved.total < saved.nextHistoryReset
        && totalFromSnapshot >= saved.nextHistoryReset;
      const events = [];
      byDay.forEach((day, date) => {
        if (day.plus) events.push({ id: `plus-${date}`, date, amount: day.plus });
        if (day.minus) events.push({ id: `minus-${date}`, date, amount: -day.minus });
      });
      const nextHistoryReset = Number.isSafeInteger(saved.nextHistoryReset) && saved.nextHistoryReset > total
        ? saved.nextHistoryReset
        : (Math.floor(Math.max(total, 0) / HISTORY_RESET_INTERVAL) + 1) * HISTORY_RESET_INTERVAL;
      return { total, events: rolledOverWhileSaving ? [] : events, nextHistoryReset };
    }
    if (totalFromSnapshot !== null) {
      return {
        total: totalFromSnapshot,
        events: [],
        nextHistoryReset: (Math.floor(Math.max(totalFromSnapshot, 0) / HISTORY_RESET_INTERVAL) + 1) * HISTORY_RESET_INTERVAL,
      };
    }
  } catch {
    // Start fresh if local storage is unavailable or contains invalid data.
  }
  return freshData();
}

function App() {
  const [data, setData] = useState(readData);
  const [notice, setNotice] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [tapMessage, setTapMessage] = useState(readTapMessage);
  const [messageDraft, setMessageDraft] = useState('');
  const [editingMessage, setEditingMessage] = useState(false);
  const today = todayKey();

  useEffect(() => {
    let active = true;
    readProfileImage().then((image) => {
      if (active && image) setAvatarUrl(URL.createObjectURL(image));
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => () => {
    if (avatarUrl) URL.revokeObjectURL(avatarUrl);
  }, [avatarUrl]);

  useEffect(() => {
    const serialized = JSON.stringify(data);
    try {
      // Save the total separately so it can be recovered if history hits a
      // browser storage quota. Keep the existing full record for migration.
      localStorage.setItem(TOTAL_STORAGE_KEY, String(data.total));
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch {
      try {
        // Releasing the old, oversized history record makes room for the
        // compact history and protects the separately saved total.
        localStorage.removeItem(STORAGE_KEY);
        localStorage.setItem(TOTAL_STORAGE_KEY, String(data.total));
        localStorage.setItem(STORAGE_KEY, serialized);
      } catch {
        // readData can still restore the total snapshot if history cannot fit.
      }
    }
  }, [data]);

  const days = useMemo(() => {
    const grouped = new Map();
    data.events.forEach((event) => {
      const day = grouped.get(event.date) ?? { date: event.date, plus: 0, minus: 0, net: 0 };
      if (event.amount > 0) day.plus += event.amount;
      else day.minus += Math.abs(event.amount);
      day.net += event.amount;
      grouped.set(event.date, day);
    });
    return [...grouped.values()].sort((a, b) => b.date.localeCompare(a.date));
  }, [data.events]);

  const todayEvents = days.find((day) => day.date === today) ?? { net: 0 };
  const weekStartDate = new Date();
  weekStartDate.setDate(weekStartDate.getDate() - 6);
  const weekStart = `${weekStartDate.getFullYear()}-${String(weekStartDate.getMonth() + 1).padStart(2, '0')}-${String(weekStartDate.getDate()).padStart(2, '0')}`;
  const weekNet = data.events.filter((event) => event.date >= weekStart).reduce((sum, event) => sum + event.amount, 0);

  function change(amount) {
    setData((current) => {
      let nextHistoryReset = current.nextHistoryReset ?? HISTORY_RESET_INTERVAL;
      if (nextHistoryReset <= current.total) {
        nextHistoryReset = (Math.floor(Math.max(current.total, 0) / HISTORY_RESET_INTERVAL) + 1) * HISTORY_RESET_INTERVAL;
      }
      const total = current.total + amount;
      if (amount > 0 && total >= nextHistoryReset) {
        return { total, events: [], nextHistoryReset: nextHistoryReset + HISTORY_RESET_INTERVAL };
      }
      const sign = amount > 0 ? 1 : -1;
      const events = [...current.events];
      const existingIndex = events.findIndex((event) => event.date === today && Math.sign(event.amount) === sign);
      if (existingIndex >= 0) {
        events[existingIndex] = { ...events[existingIndex], amount: events[existingIndex].amount + amount };
      } else {
        events.push({ id: `${sign > 0 ? 'plus' : 'minus'}-${today}`, date: today, amount });
      }
      return { total, events, nextHistoryReset };
    });
    setNotice(tapMessage);
    window.setTimeout(() => setNotice(''), 1100);
  }

  function reset() {
    if (data.events.length && window.confirm('Clear your count and all saved history?')) setData(freshData());
  }

  async function chooseProfileImage(event) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const image = await prepareProfileImage(file);
      await saveProfileImage(image);
      setAvatarUrl(URL.createObjectURL(image));
    } catch {
      window.alert('Could not save that image. Please try another photo.');
    }
  }

  function saveTapMessage(event) {
    event.preventDefault();
    const nextMessage = messageDraft.trim();
    try {
      localStorage.setItem(MESSAGE_KEY, nextMessage);
    } catch {
      window.alert('Could not save your message in this browser.');
      return;
    }
    setTapMessage(nextMessage);
    setNotice('');
    setEditingMessage(false);
  }

  function dayName(value) {
    if (value === today) return 'Today';
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    if (value === yesterdayKey) return 'Yesterday';
    return new Date(`${value}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long' });
  }

  function prettyDate(value) {
    return new Date(`${value}T12:00:00`).toLocaleDateString(undefined, {
      month: 'short', day: 'numeric', year: new Date().getFullYear() === Number(value.slice(0, 4)) ? undefined : 'numeric',
    });
  }

  const signed = (value) => `${value > 0 ? '+' : ''}${value.toLocaleString()}`;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Countly home"><span className="brand-mark">↗</span><span className="brand-name">count<span>ly</span></span></a>
        <span className="header-note">Small steps add up.</span>
      </header>
      <main className="main">
        <div className="eyebrow">Your personal counter</div>
        <h1 className="title">Keep your momentum.</h1>
        <label className="profile-upload profile-upload-large" title="Choose or change your photo">
          <input className="profile-input" type="file" accept="image/*" onChange={chooseProfileImage} aria-label="Choose or change your profile photo" />
          {avatarUrl ? <img className="profile-photo" src={avatarUrl} alt="Your profile" /> : <span className="profile-placeholder" aria-hidden="true">+</span>}
        </label>

        <section className="counter-card" aria-label="Counter">
          <div className="counter-top">
            <span className="today-pill"><i className="live-dot" />{new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
            <button className="reset" onClick={reset} title="Clear all counts and history">Reset history</button>
          </div>
          <p className="count-label">Your total count</p>
          <div className="count-number" aria-live="polite">{data.total.toLocaleString()}</div>
          <div className="controls">
            <button className="control minus" onClick={() => change(-1)} aria-label="Decrease count by one"><span className="symbol">−</span><span>One</span></button>
            <button className="control plus" onClick={() => change(1)} aria-label="Increase count by one"><span className="symbol">+</span><span>Add one</span></button>
          </div>
          <div className="counter-foot" aria-live="polite">
            {editingMessage ? (
              <form className="message-form" onSubmit={saveTapMessage}>
                <input autoFocus maxLength={80} value={messageDraft} onChange={(event) => setMessageDraft(event.target.value)} placeholder="Write your message" aria-label="Message to show after each tap" />
                <button type="submit">Save</button>
              </form>
            ) : (
              <button className="message-display" onClick={() => { setMessageDraft(tapMessage); setEditingMessage(true); }} title="Tap to write or change your message">
                {notice || tapMessage || 'Tap to write your message'}
              </button>
            )}
          </div>
        </section>

        <section className="stats" aria-label="Progress summary">
          <div className="stat"><div className="stat-label">Today</div><div className="stat-value">{signed(todayEvents.net)}</div><div className="stat-caption">net change</div></div>
          <div className="stat"><div className="stat-label">Last 7 days</div><div className="stat-value">{signed(weekNet)}</div><div className="stat-caption">net change</div></div>
          <div className="stat"><div className="stat-label">Days active</div><div className="stat-value">{days.length}</div><div className="stat-caption">with activity</div></div>
        </section>

        <section className="history">
          <div className="history-head"><div><div className="history-title">Your timeline</div><div className="history-sub">Daily activity and running total</div></div><span className="range">ALL TIME</span></div>
          {days.length === 0 ? <div className="timeline empty">Your first count will start the timeline here.</div> : (
            <ol className="timeline">{days.map((day) => <li className="day" key={day.date}>
              <div><div className="day-name">{dayName(day.date)}</div><div className="day-date">{prettyDate(day.date)}</div></div>
              <div className="changes"><span className={day.plus ? 'positive' : 'zero'}>+{day.plus}</span><span className="zero">·</span><span className={day.minus ? 'negative' : 'zero'}>−{day.minus}</span></div>
              <div className="day-total">{signed(day.net)}<small>that day</small></div>
            </li>)}</ol>
          )}
        </section>
        <p className="footer">Saved on this device <b>·</b> Your progress is always yours</p>
      </main>
    </div>
  );
}

export default App;
