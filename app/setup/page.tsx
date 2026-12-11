import { SetupForm } from "@/components/AuthForms";
import Wave from "@/components/Wave";

export const dynamic = "force-dynamic";

export default function SetupPage() {
  const enabled = Boolean(process.env.SETUP_TOKEN);
  return (
    <main className="auth">
      <h1>Творя с AI<small>Нова парола</small></h1>
      <Wave />
      {enabled ? <SetupForm /> : (
        <div className="panel">
          <p><b>Забравена парола?</b></p>
          <ol>
            <li>В Netlify отвори Project configuration → Environment variables.</li>
            <li>Добави SETUP_TOKEN с нова тайна фраза и я запиши.</li>
            <li>Отвори Deploys → Trigger deploy → Deploy project и изчакай да приключи.</li>
            <li>Върни се на тази страница, въведи фразата и новата парола.</li>
            <li>После изтрий SETUP_TOKEN от Netlify.</li>
          </ol>
          <p><a className="btn sm" href="/login">← Към входа</a></p>
        </div>
      )}
    </main>
  );
}
