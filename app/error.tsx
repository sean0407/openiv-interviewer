"use client";
export default function Broken({ reset }: { reset: () => void }) {
  return <main className="login"><h1>暫時無法使用</h1><p>請稍後再試。</p><button className="main" onClick={reset}>再試一次</button></main>;
}
