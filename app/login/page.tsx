import { LoginForm } from "@/components/AuthForms";
import Wave from "@/components/Wave";

export default function LoginPage() {
  return (
    <main className="auth">
      <h1>Творя с AI<small>Вход за администратори</small></h1>
      <Wave />
      <LoginForm />
      <p style={{ textAlign: "center", marginTop: 14 }}><a href="/setup" className="muted">Забравена парола?</a></p>
    </main>
  );
}
