import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { DATA_ITEMS, GRIEVANCE_DAYS, NOTICE_VERSION, PROCESSORS, RETENTION, privacyContact } from "@/lib/privacy";

export const metadata: Metadata = {
  title: "Privacy notice · Dukaan Saathi",
  description: "What Dukaan Saathi collects, why, who processes it, how long it's kept, and your rights under India's DPDP Act.",
};

// Standalone notice (DPDP Rules 2025, Rule 3): itemised data with the purpose of each, how to
// withdraw consent, exercise rights and complain to the Data Protection Board. Content lives in lib/privacy.ts.

export default function Privacy() {
  const contact = privacyContact();
  return (
    <main className="mx-auto max-w-3xl px-4 pb-20 pt-6">
      <Link href="/" className="mono inline-flex items-center gap-1.5 rounded-md border-2 border-transparent px-2 py-1.5 text-xs font-bold hover:border-ink hover:bg-brand">
        <ArrowLeft className="h-4 w-4" /> Dukaan Saathi
      </Link>

      <h1 className="mt-8 text-4xl font-black uppercase sm:text-5xl">Privacy notice</h1>
      <p className="mono mt-3 text-xs text-ink-3">Version {NOTICE_VERSION}</p>
      <p className="mt-5 text-[15px] text-ink-2">
        Dukaan Saathi helps kirana shops manage stock, and lets delivery drivers (porters) take jobs from those shops. This notice says what personal data we use, why, who helps us process it, how long we keep it, and how you can see, correct or delete it. It follows India&apos;s Digital Personal Data Protection Act, 2023 and the DPDP Rules, 2025.
      </p>

      <Section title="What we collect and why">
        <div className="overflow-x-auto paper rounded-md">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead>
              <tr className="mono border-b-2 border-ink bg-surface-2 text-[11px]">
                <th className="p-3">Data</th>
                <th className="p-3">Why we use it</th>
                <th className="p-3">From</th>
              </tr>
            </thead>
            <tbody>
              {DATA_ITEMS.map((d) => (
                <tr key={d.item} className="border-b-2 border-surface-3 align-top last:border-0">
                  <td className="p-3 font-medium">{d.item}</td>
                  <td className="p-3 text-ink-2">{d.purpose}</td>
                  <td className="mono p-3 text-[11px] text-ink-3">{d.who === "both" ? "Shops, porters" : d.who === "shop" ? "Shops" : "Porters"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-sm text-ink-2">
          We don&apos;t sell personal data and don&apos;t use it for advertising. Sharing anonymised demand with distributors is off unless you turn it on in Settings, and it never includes names, khata or prices. Accounts are for adults (18+) only.
        </p>
      </Section>

      <Section title="Your customers' khata">
        <p>
          When you record khata, you collect your customers&apos; names and what they owe, for your shop. We store and process those entries only to run your credit book for you, and never contact your customers. If a customer asks you to correct or remove their entry, you can delete it in Settings → Your data.
        </p>
      </Section>

      <Section title="Voice">
        <ul className="list-disc space-y-1.5 pl-5">
          <li>Saathi only listens while you hold the mic, while a live talk is on (you tap End to stop), or to a voice note you send. It is never always on.</li>
          <li>What you say is turned into text by Google Gemini to answer you. We never store the recording. The text is kept in the bot log, like a typed message.</li>
          <li>When you speak, Saathi answers by voice too. Turn this off in Settings, or send VOICE OFF on WhatsApp or Telegram.</li>
          <li>Speaking can never approve an order. You approve by tapping Approve or typing YES.</li>
          <li>Your customers may be nearby. Don&apos;t speak about a customer, or record them, without asking them first.</li>
        </ul>
        <div lang="hi" className="mt-3 space-y-2 text-sm text-ink-2">
          <p lang="hi">आवाज़: Saathi सिर्फ़ तब सुनता है जब आप माइक दबाएं, लाइव बात चालू हो, या वॉइस नोट भेजें। आपकी बात लिखे शब्दों में बदली जाती है; रिकॉर्डिंग कभी रखी नहीं जाती। बोलकर ऑर्डर मंज़ूर नहीं होता। ग्राहकों के बारे में बोलने से पहले उनसे पूछ लें।</p>
          <p lang="kn">ಧ್ವನಿ: ನೀವು ಮೈಕ್ ಒತ್ತಿದಾಗ, ಲೈವ್ ಮಾತು ಆನ್ ಇದ್ದಾಗ ಅಥವಾ ವಾಯ್ಸ್ ನೋಟ್ ಕಳುಹಿಸಿದಾಗ ಮಾತ್ರ Saathi ಕೇಳುತ್ತದೆ. ನಿಮ್ಮ ಮಾತನ್ನು ಬರಹವಾಗಿ ಬದಲಿಸಲಾಗುತ್ತದೆ; ರೆಕಾರ್ಡಿಂಗ್ ಅನ್ನು ಎಂದಿಗೂ ಇಟ್ಟುಕೊಳ್ಳುವುದಿಲ್ಲ. ಮಾತಿನಿಂದ ಆರ್ಡರ್ ಅನುಮೋದನೆ ಆಗುವುದಿಲ್ಲ. ಗ್ರಾಹಕರ ಬಗ್ಗೆ ಮಾತಾಡುವ ಮೊದಲು ಅವರನ್ನು ಕೇಳಿ.</p>
          <p lang="ta">குரல்: நீங்கள் மைக்கை அழுத்தும்போது, லைவ் பேச்சு ஆன் ஆக இருக்கும்போது அல்லது வாய்ஸ் நோட் அனுப்பும்போது மட்டுமே Saathi கேட்கும். நீங்கள் சொல்வது எழுத்தாக மாற்றப்படும்; பதிவு ஒருபோதும் வைக்கப்படாது. பேசுவதால் ஆர்டர் அங்கீகரிக்கப்படாது. வாடிக்கையாளர்களைப் பற்றி பேசும் முன் அவர்களிடம் கேளுங்கள்.</p>
          <p lang="te">వాయిస్: మీరు మైక్ నొక్కినప్పుడు, లైవ్ మాట ఆన్‌లో ఉన్నప్పుడు లేదా వాయిస్ నోట్ పంపినప్పుడు మాత్రమే Saathi వింటుంది. మీరు చెప్పింది రాతగా మార్చబడుతుంది; రికార్డింగ్ ఎప్పుడూ ఉంచబడదు. మాటతో ఆర్డర్ ఆమోదం కాదు. కస్టమర్ల గురించి మాట్లాడే ముందు వారిని అడగండి.</p>
        </div>
      </Section>

      <Section title="Who processes it for us">
        <ul className="grid gap-2">
          {PROCESSORS.map((p) => (
            <li key={p.name} className="paper rounded-md p-3 text-sm">
              <span className="font-bold">{p.name}</span>: {p.what}. <span className="text-ink-3">Where: {p.where}.</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-ink-2">Some of these process data outside India. We only use them for the purposes above.</p>
      </Section>

      <Section title="How long we keep it">
        <ul className="list-disc space-y-1.5 pl-5">
          <li>Your account and shop records: until you delete your account.</li>
          <li>Bot conversation logs: {Math.round(RETENTION.agentRunsDays / 30)} months (the law asks us to keep logs for at least a year), then deleted.</li>
          <li>Original bill and khata photos: {RETENTION.billPhotosDays} days. What was read from them stays in your records.</li>
          <li>Your voice recordings: never stored. Only the text of what you said is kept, in the bot log.</li>
          <li>Spoken replies sent on WhatsApp: deleted as soon as WhatsApp has them. Any left over are removed after {RETENTION.voiceReplyClipsHours} hour, and within a day at the latest.</li>
          <li>Messages from WhatsApp numbers that aren&apos;t linked to a shop: answered, but the text isn&apos;t stored.</li>
          <li>When you delete your account, everything above goes, including your khata, photos and logs. Payments still open with another shop or porter must be settled first.</li>
        </ul>
      </Section>

      <Section title="Your rights">
        <ul className="list-disc space-y-1.5 pl-5">
          <li><b>See and download</b> your data: Settings → Your data → Download my data.</li>
          <li><b>Correct</b> it: edit your name, shop and location in Settings; delete wrong khata entries in Settings → Your data.</li>
          <li><b>Withdraw consent and erase</b>: Settings → Your data → Delete my account. Unlinking WhatsApp or Telegram, or turning off sharing, stops just that.</li>
          <li><b>Nominate</b> someone to act for you if you die or can&apos;t: write to us (below).</li>
          <li><b>Complain</b> to us first; we reply within {GRIEVANCE_DAYS} days. If you&apos;re not satisfied, you can complain to the Data Protection Board of India.</li>
        </ul>
      </Section>

      <Section title="Contact">
        <div className="paper rounded-md p-4 text-sm">
          <div className="font-bold">{contact.name}</div>
          {contact.email ? (
            <a href={`mailto:${contact.email}`} className="underline underline-offset-2">
              {contact.email}
            </a>
          ) : (
            <div className="text-critical">Contact email not set up yet (PRIVACY_CONTACT_EMAIL).</div>
          )}
          <div className="mt-1 text-ink-3">Include your username or linked phone number so we can find your account.</div>
        </div>
        <p className="mt-3 text-sm text-ink-2">If there&apos;s ever a breach affecting your data, we&apos;ll tell you on your linked WhatsApp or Telegram and report it to the Data Protection Board.</p>
      </Section>
    </main>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-xl font-black uppercase">{title}</h2>
      <div className="mt-3 text-[15px] leading-relaxed text-ink-2">{children}</div>
    </section>
  );
}
