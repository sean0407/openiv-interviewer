import Link from "next/link";
export default function Missing() {
  return <main className="login"><h1>找不到這一頁</h1><p>可能已移除，或你沒有權限看。</p><Link href="/" className="button main">回到職缺</Link></main>;
}
