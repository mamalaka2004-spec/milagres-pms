import { Bot } from "lucide-react";
import { requirePageAuth } from "@/lib/auth";
import { MilaShell } from "@/components/mila/mila-shell";

export const dynamic = "force-dynamic";

export default async function MilaPage() {
  await requirePageAuth();
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-xl bg-brand-500 flex items-center justify-center shrink-0">
          <Bot size={16} className="text-white" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-lg lg:text-xl font-bold text-gray-900 leading-tight">Chat do Site · Mila</h1>
          <p className="text-xs text-gray-500">Conversas do site em tempo real, origem das visitas e contatos dos leads</p>
        </div>
      </div>
      <MilaShell />
    </div>
  );
}
