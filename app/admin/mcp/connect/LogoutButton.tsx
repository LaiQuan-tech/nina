"use client";

/** 同意頁「換帳號」：登出後回登入頁，登入後帶著原本的授權參數回來。 */
export default function LogoutButton({ next }: { next: string }) {
  async function logout() {
    await fetch("/api/admin/login", { method: "DELETE" }).catch(() => {});
    window.location.replace(`/admin/login?next=${encodeURIComponent(next)}`);
  }
  return (
    <button
      type="button"
      onClick={logout}
      style={{
        minHeight: 44,
        borderRadius: 12,
        border: "1px solid rgba(0,0,0,.18)",
        background: "#fff",
        fontSize: 15,
        cursor: "pointer",
      }}
    >
      登出，改用其他帳號
    </button>
  );
}
