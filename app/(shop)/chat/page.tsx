import { Chat } from "@/components/chat";
import { geminiConfigured, liveConfigured } from "@/lib/ai/gemini";
import { needsNoticeConsent } from "@/lib/privacy";
import { requireShop } from "@/lib/session";

const SUGGESTIONS = {
  en: ["What should I order today?", "What's about to expire?", "Maggi is finished", "20 Parle-G left", "What do I need for the festival?", "Can I order with neighbours?"],
  hi: ["Aaj kya order karun?", "Kya expire hone wala hai?", "Maggi khatam ho gaya", "Parle-G 20 bacha hai", "Festival ke liye kya mangau?", "Padosi dukaan ke saath order?"],
  kn: ["ಇವತ್ತು ಏನು ಆರ್ಡರ್ ಮಾಡಲಿ?", "ಯಾವುದು ಎಕ್ಸ್‌ಪೈರ್ ಆಗ್ತಿದೆ?", "Maggi ಖಾಲಿ ಆಯ್ತು", "Parle-G 20 ಉಳಿದಿದೆ", "ಹಬ್ಬಕ್ಕೆ ಏನು ತರಿಸಲಿ?", "ಪಕ್ಕದ ಅಂಗಡಿ ಜೊತೆ ಆರ್ಡರ್?"],
  ta: ["இன்று என்ன ஆர்டர் செய்யலாம்?", "எது எக்ஸ்பைர் ஆகப்போகிறது?", "Maggi தீர்ந்துவிட்டது", "Parle-G 20 மீதி இருக்கு", "பண்டிகைக்கு என்ன வாங்கணும்?", "பக்கத்து கடையோடு ஆர்டர்?"],
  te: ["ఈరోజు ఏమి ఆర్డర్ చేయాలి?", "ఏది ఎక్స్‌పైర్ అవుతోంది?", "Maggi అయిపోయింది", "Parle-G 20 మిగిలాయి", "పండగకి ఏమి తెప్పించాలి?", "పక్క షాప్‌తో కలిసి ఆర్డర్?"],
};

export default async function ChatPage() {
  const shop = await requireShop();
  const L = shop.language;
  const suggestions = SUGGESTIONS[L] ?? SUGGESTIONS.en;
  return (
    <Chat
      suggestions={suggestions}
      aiEnabled={geminiConfigured()}
      shopId={shop.id}
      lang={L}
      voice={{ allowed: !needsNoticeConsent(shop, true), live: liveConfigured() }}
    />
  );
}
