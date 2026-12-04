import { useState, useMemo } from "react";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useConversations } from "@/hooks/use-inbox";
import { NotificationBell } from "@/components/NotificationBell";
import { BrandFooter } from "@/components/BrandFooter";
import { KanbanView } from "@/components/KanbanView";
import { Button } from "@/components/ui/button";
import { LogOut, Bot, BotOff, ClipboardList, LayoutGrid, Sparkles, MessageSquare, Zap, Activity, BarChart3, Send, Search, X, Users, Bell, Clock, EllipsisVertical, KeyRound, CalendarCheck, AlertTriangle, FileSpreadsheet, Loader2, Download, ExternalLink } from "lucide-react";
import type { Conversation } from "@shared/schema";
import { usePwaInstall } from "@/hooks/use-pwa-install";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Link, useLocation } from "wouter";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const pulseLineAnimation = `
@keyframes pulse-line {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}
.animate-pulse-line { animation: pulse-line 3s ease-in-out infinite; }
`;

export default function InboxPage() {
  const INITIAL_VISIBLE_CONVERSATIONS = 50;
  const LOAD_MORE_STEP = 20;
  const { logout, user, isAdmin, isPrimaryAdmin } = useAuth();
  const { canInstall, installed, promptInstall } = usePwaInstall();
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const installPlatform = useMemo(() => {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    return {
      inApp: /FBAN|FBAV|Instagram|Line\/|WhatsApp|Twitter|Snapchat|Pinterest|MicroMessenger|; wv\)/i.test(ua),
      ios: /iPad|iPhone|iPod/i.test(ua) || (/Macintosh/i.test(ua) && (navigator as any).maxTouchPoints > 1),
      android: /Android/i.test(ua),
      chrome: /Chrome\//i.test(ua) && !/SamsungBrowser|OPR\/|Edg|; wv\)|FBAN|FBAV/i.test(ua),
    };
  }, []);

  const handleInstallClick = async () => {
    const result = await promptInstall();
    if (result === "unavailable") setShowInstallHelp(true);
  };

  const openInChrome = () => {
    const target = `${window.location.host}${window.location.pathname}${window.location.search}`;
    window.location.href = `intent://${target}#Intent;scheme=https;package=com.android.chrome;end`;
  };
  const [daysToShow, setDaysToShow] = useState(7);
  const [location, setLocation] = useLocation();
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [visibleConversations, setVisibleConversations] = useState(INITIAL_VISIBLE_CONVERSATIONS);
  const maxDays = 30;
  const iaHref = isAdmin ? "/ai-agent" : "/agent-ai";

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 350);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const { data: availabilities = [] } = useQuery<Array<{ id: number }>>({
    queryKey: ["/api/availabilities"],
    enabled: isAdmin,
    staleTime: 0,
  });
  const noAvailability = isAdmin && availabilities.length === 0;
  // Keep enough backlog so operational columns can show their own 50 (+20) cards.
  const serverLimit = useMemo(() => Math.min(Math.max(visibleConversations * 6, 120), 600), [visibleConversations]);

  const { data: conversations = [], isLoading: loadingList } = useConversations(serverLimit);

  // Búsqueda global en el servidor (nombre, teléfono o mensaje), sin importar antigüedad.
  const isServerSearch = debouncedSearch.length >= 3;
  const { data: serverSearchResults = [], isFetching: searchingServer } = useQuery<Conversation[]>({
    queryKey: ["/api/conversations/search", debouncedSearch],
    enabled: isServerSearch,
    queryFn: async () => {
      const res = await fetch(`/api/conversations/search?q=${encodeURIComponent(debouncedSearch)}&limit=40`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Falló la búsqueda");
      return res.json();
    },
    placeholderData: (previousData) => previousData,
    staleTime: 30 * 1000,
  });

  const filteredByRangeAndSearch = useMemo(() => {
    const now = new Date();
    const cutoff = new Date(now.getTime() - daysToShow * 24 * 60 * 60 * 1000);
    const query = searchQuery.toLowerCase().trim();
    
    return conversations.filter((c) => {
      if (query) {
        const nameMatch = c.contactName?.toLowerCase().includes(query);
        const messageMatch = c.lastMessage?.toLowerCase().includes(query);
        const phoneMatch = c.waId?.includes(query);
        return nameMatch || messageMatch || phoneMatch;
      }

      if (c.orderStatus === "pending" || c.orderStatus === "ready" || c.orderStatus === "delivered") {
        return true;
      }

      if (!c.lastMessageTimestamp) return true;
      return new Date(c.lastMessageTimestamp) >= cutoff;
    });
  }, [conversations, daysToShow, searchQuery]);

  const serverHasMoreConversations = conversations.length >= serverLimit;
  const hasHiddenColumnsByLimit = useMemo(() => {
    const limit = Math.max(1, visibleConversations);
    let humano = 0;
    let nuevo = 0;
    let llamar = 0;
    let pending = 0;
    let ready = 0;
    let delivered = 0;

    for (const conversation of filteredByRangeAndSearch) {
      if (conversation.needsHumanAttention) {
        humano++;
      } else if (conversation.orderStatus === "pending") {
        pending++;
      } else if (conversation.orderStatus === "ready") {
        ready++;
      } else if (conversation.orderStatus === "delivered") {
        delivered++;
      } else if (conversation.shouldCall) {
        llamar++;
      } else {
        nuevo++;
      }

      if (
        humano > limit ||
        nuevo > limit ||
        llamar > limit ||
        pending > limit ||
        ready > limit ||
        delivered > limit
      ) {
        return true;
      }
    }

    return false;
  }, [filteredByRangeAndSearch, visibleConversations]);
  const hasMoreConversations = serverHasMoreConversations || hasHiddenColumnsByLimit;
  const listForDisplay = isServerSearch ? serverSearchResults : filteredByRangeAndSearch;
  const showLoadMore = !isServerSearch && hasMoreConversations;

  useEffect(() => {
    setVisibleConversations(INITIAL_VISIBLE_CONVERSATIONS);
  }, [daysToShow, searchQuery]);

  const handleLoadMore = () => {
    setVisibleConversations((count) => count + LOAD_MORE_STEP);
  };

  return (
    <div className="h-[100dvh] w-full overflow-hidden bg-slate-900 text-foreground flex flex-col">
      <style dangerouslySetInnerHTML={{ __html: pulseLineAnimation }} />
      
      {/* Desktop Header - Futuristic */}
      <div className="hidden md:flex items-center justify-between px-5 py-3 bg-slate-900/85 backdrop-blur-xl flex-shrink-0 border-b border-emerald-500/20 relative overflow-hidden shadow-[0_8px_30px_-16px_rgba(16,185,129,0.45)] [&_button]:transition-transform [&_button]:duration-100 [&_button]:active:scale-90">
        {/* Glow + line effects */}
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(16,185,129,0.12),transparent_60%)]" />
        <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-emerald-500 to-transparent animate-pulse-line" />
        
        <div className="relative flex items-center gap-4">
          <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-500 flex items-center justify-center shadow-lg shadow-emerald-500/40 ring-1 ring-white/10">
            <MessageSquare className="h-5 w-5 text-white" />
          </div>
          <div>
            <h1 className="font-bold text-lg text-white flex items-center gap-2">
              IQExcelencia Agent <span className="text-transparent bg-clip-text bg-gradient-to-r from-emerald-400 to-cyan-400">IA</span>
              <Zap className="h-4 w-4 text-yellow-400" />
            </h1>
            <p className="text-xs text-slate-400 flex items-center gap-1">
              <Activity className="h-3 w-3 text-emerald-400" />
              Sistema activo
            </p>
          </div>
        </div>
        
        {/* Search Bar */}
        <div className="flex-1 max-w-md mx-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <Input
              type="text"
              placeholder="Buscar por nombre, mensaje o telefono..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-10 rounded-xl pl-10 pr-8 bg-slate-800/70 border-slate-600/70 text-white placeholder:text-slate-400 transition-colors focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/25"
              data-testid="input-search"
            />
            {isServerSearch && searchingServer ? (
              <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-emerald-400" />
            ) : searchQuery ? (
              <button
                onClick={() => setSearchQuery("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </div>
        </div>
        
        <div className="flex items-center gap-1">
          <NotificationBell />
          <Link href="/push-settings">
            <Button variant="ghost" size="icon" title="Push" data-testid="button-push-settings-desktop" className="text-slate-400 hover:text-emerald-400 hover:bg-emerald-500/10">
              <Bell className="h-5 w-5" />
            </Button>
          </Link>
          <Link href="/analytics">
            <Button variant="ghost" size="icon" title="Analytics" data-testid="button-analytics-desktop" className="text-slate-400 hover:text-cyan-400 hover:bg-cyan-500/10">
              <BarChart3 className="h-5 w-5" />
            </Button>
          </Link>
          <Link href="/reportes">
            <Button variant="ghost" size="icon" title="Reportes" data-testid="button-reports-desktop" className="text-slate-400 hover:text-emerald-400 hover:bg-emerald-500/10">
              <FileSpreadsheet className="h-5 w-5" />
            </Button>
          </Link>
          {canInstall && (
            <Button variant="ghost" size="icon" title="Instalar app" onClick={() => promptInstall()} data-testid="button-install-pwa-desktop" className="text-slate-400 hover:text-cyan-400 hover:bg-cyan-500/10">
              <Download className="h-5 w-5" />
            </Button>
          )}
          <Link href="/bulk-send">
            <Button variant="ghost" size="icon" title="Envio masivo" data-testid="button-bulk-send-desktop" className="text-slate-400 hover:text-emerald-300 hover:bg-emerald-500/10">
              <Send className="h-5 w-5" />
            </Button>
          </Link>
          {isAdmin && (
            <>
              <Link href="/follow-up">
                <Button variant="ghost" size="icon" title="Seguimiento" data-testid="button-follow-up-desktop" className="text-slate-400 hover:text-emerald-400 hover:bg-emerald-500/10">
                  <ClipboardList className="h-5 w-5" />
                </Button>
              </Link>
              <Link href="/agents">
                <Button variant="ghost" size="icon" title="Agentes" data-testid="button-agents-desktop" className="text-slate-400 hover:text-violet-400 hover:bg-violet-500/10">
                  <Users className="h-5 w-5" />
                </Button>
              </Link>
              {isPrimaryAdmin && (
                <Link href="/access">
                  <Button variant="ghost" size="icon" title="Accesos" data-testid="button-access-desktop" className="text-slate-400 hover:text-amber-400 hover:bg-amber-500/10">
                    <KeyRound className="h-5 w-5" />
                  </Button>
                </Link>
              )}
            </>
          )}
          <div className="h-6 w-px bg-slate-600 mx-2" />
          <Link href={iaHref}>
            <Button variant="ghost" size="icon" title="IA" data-testid="button-ai-desktop" className="text-slate-400 hover:text-emerald-400 hover:bg-emerald-500/10">
              <Bot className="h-5 w-5" />
            </Button>
          </Link>
          <Link href="/reminders">
            <Button variant="ghost" size="icon" title="Recordatorios" data-testid="button-reminders-desktop" className="text-slate-400 hover:text-amber-400 hover:bg-amber-500/10">
              <Clock className="h-5 w-5" />
            </Button>
          </Link>
          <div className="flex items-center gap-2 rounded-xl bg-slate-800/70 px-3 py-1.5 ring-1 ring-slate-600/60">
            <div className="h-2 w-2 bg-emerald-400 rounded-full animate-pulse" />
            <span className="text-sm text-slate-300 font-medium">{user?.username}</span>
          </div>
          <Button variant="ghost" size="icon" onClick={() => logout()} title="Logout" className="text-slate-400 hover:text-red-400 hover:bg-red-500/10">
            <LogOut className="h-5 w-5" />
          </Button>
        </div>
      </div>
      {noAvailability && (
        <div className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          <span className="flex-1">La IA no tiene horarios configurados, así que no podrá ofrecer citas.</span>
          <Link href="/citas">
            <Button size="sm" variant="outline" className="h-7 border-amber-500/40 bg-transparent text-amber-800 hover:bg-amber-500/10 dark:text-amber-200">
              Configurar
            </Button>
          </Link>
        </div>
      )}
      {/* Kanban View - responsive para movil y desktop */}
      <div className="flex flex-1 min-h-0 pb-14 md:pb-0">
        <KanbanView
          conversations={listForDisplay}
          isLoading={loadingList}
          daysToShow={daysToShow}
          onDaysChange={setDaysToShow}
          onLoadMore={handleLoadMore}
          hasMoreConversations={showLoadMore}
          maxDays={maxDays}
          columnVisibleLimit={visibleConversations}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onClearSearch={() => setSearchQuery("")}
        />
      </div>
      {!loadingList && showLoadMore && (
        <div className="hidden md:flex justify-center px-3 py-2 border-t border-slate-700/40 bg-slate-900/80">
          <Button
            onClick={handleLoadMore}
            variant="outline"
            className="h-9 border-slate-600 text-slate-200 hover:bg-slate-800"
            data-testid="button-load-more-conversations"
          >
            Ver mas (+20)
          </Button>
        </div>
      )}
      <BrandFooter className="hidden md:block border-t border-slate-800 bg-slate-950/80 px-4 py-2" />
      {/* Mobile Bottom Navigation - purple/cyan light style */}
      <div className="md:hidden fixed bottom-0 left-0 right-0 bg-white/90 backdrop-blur-2xl border-t border-[#00CFFF]/30 dark:bg-[#1a1028]/95 dark:border-[#7A3DB8]/50 flex justify-around items-center py-1.5 px-1 z-50">
        <Link href="/">
          <button className={`flex flex-col items-center px-3 py-1 rounded-xl transition-all ${location === '/' ? 'text-[#7A3DB8] bg-[#7A3DB8]/10 dark:text-white dark:bg-[#7A3DB8]/30' : 'text-slate-500 dark:text-slate-300'}`}>
            <LayoutGrid className="h-5 w-5" />
            <span className="text-[10px] mt-0.5 font-medium">Inbox</span>
          </button>
        </Link>
        <Link href={iaHref}>
          <button className={`flex flex-col items-center px-3 py-1 rounded-xl transition-all ${location === iaHref ? 'text-[#7A3DB8] bg-[#7A3DB8]/10 dark:text-white dark:bg-[#7A3DB8]/30' : 'text-slate-500 dark:text-slate-300'}`}>
            <Bot className="h-5 w-5" />
            <span className="text-[10px] mt-0.5 font-medium">IA</span>
          </button>
        </Link>
        <Link href="/analytics">
          <button className={`flex flex-col items-center px-3 py-1 rounded-xl transition-all ${location === '/analytics' ? 'text-[#00CFFF] bg-[#00CFFF]/10 dark:text-white dark:bg-[#00CFFF]/25' : 'text-slate-500 dark:text-slate-300'}`}>
            <BarChart3 className="h-5 w-5" />
            <span className="text-[10px] mt-0.5 font-medium">Stats</span>
          </button>
        </Link>
        <Link href="/citas">
          <button className={`flex flex-col items-center px-3 py-1 rounded-xl transition-all ${location === '/citas' ? 'text-[#7A3DB8] bg-[#7A3DB8]/10 dark:text-white dark:bg-[#7A3DB8]/30' : 'text-slate-500 dark:text-slate-300'}`}>
            <CalendarCheck className="h-5 w-5" />
            <span className="text-[10px] mt-0.5 font-medium">Citas</span>
          </button>
        </Link>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className={`flex flex-col items-center px-3 py-1 rounded-xl transition-all ${(location === '/reminders' || location === '/push-settings' || location === '/follow-up' || location === '/agents' || location === '/access' || location === '/bulk-send') ? 'text-[#7A3DB8] bg-[#7A3DB8]/10 dark:text-white dark:bg-[#7A3DB8]/30' : 'text-slate-500 dark:text-slate-300'}`}>
              <EllipsisVertical className="h-5 w-5" />
              <span className="text-[10px] mt-0.5 font-medium">Mas</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="end" className="mb-2 w-48 bg-white border-[#00CFFF]/30 text-slate-700 shadow-xl dark:bg-[#1a1028] dark:border-[#7A3DB8]/50 dark:text-slate-100">
            {!installed && (
              <DropdownMenuItem onClick={handleInstallClick} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30" data-testid="button-install-pwa-mobile">
                <Download className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
                Instalar app
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => setLocation("/reminders")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
              <Clock className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
              Recordatorios
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setLocation("/reportes")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
              <FileSpreadsheet className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
              Reportes
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setLocation("/bulk-send")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
              <Send className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
              Envio masivo
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setLocation("/push-settings")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
              <Bell className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
              Push
            </DropdownMenuItem>
            {isAdmin && (
              <DropdownMenuItem onClick={() => setLocation("/follow-up")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
                <ClipboardList className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
                Seguimiento
              </DropdownMenuItem>
            )}
            {isAdmin && (
              <DropdownMenuItem onClick={() => setLocation("/agents")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
                <Users className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
                Agentes
              </DropdownMenuItem>
            )}
            {isPrimaryAdmin && (
              <DropdownMenuItem onClick={() => setLocation("/access")} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
                <KeyRound className="h-4 w-4 mr-2 text-[#7A3DB8] dark:text-white" />
                Accesos
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => logout()} className="focus:bg-[#7A3DB8]/10 dark:focus:bg-[#7A3DB8]/30">
              <LogOut className="h-4 w-4 mr-2 text-[#00CFFF] dark:text-white" />
              Salir
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog open={showInstallHelp} onOpenChange={setShowInstallHelp}>
        <DialogContent className="max-w-sm border-slate-700 bg-slate-900 text-slate-100">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Download className="h-4 w-4 text-cyan-400" /> Instalar la app
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm text-slate-300">
            {installPlatform.ios ? (
              <ol className="list-decimal space-y-1 pl-4">
                <li>Toca el botón <strong>Compartir</strong> (□↑) de Safari.</li>
                <li>Elige <strong>Agregar a pantalla de inicio</strong>.</li>
                <li>Confirma con <strong>Agregar</strong>.</li>
              </ol>
            ) : installPlatform.android && !installPlatform.chrome ? (
              <>
                <p>
                  Este navegador <strong>no permite instalar la app</strong>. Ábrela en <strong>Google Chrome</strong> y
                  toca “Instalar app”.
                </p>
                <Button onClick={openInChrome} className="w-full bg-gradient-to-r from-emerald-600 to-cyan-600 border-0 transition-transform active:scale-[0.98]">
                  <ExternalLink className="mr-2 h-4 w-4" /> Abrir en Chrome
                </Button>
                <ol className="list-decimal space-y-1 pl-4 text-xs text-slate-400">
                  <li>En Chrome, abre el menú <strong>⋮</strong>.</li>
                  <li>Toca <strong>Instalar aplicación</strong> o <strong>Agregar a pantalla principal</strong>.</li>
                  <li>Confirma.</li>
                </ol>
              </>
            ) : installPlatform.inApp ? (
              <p>
                Abre esta página en <strong>Chrome</strong> (menú → “Abrir en Chrome”) y vuelve a tocar
                “Instalar app”.
              </p>
            ) : (
              <ol className="list-decimal space-y-1 pl-4">
                <li>Abre el menú <strong>⋮</strong> de Chrome.</li>
                <li>Toca <strong>Instalar aplicación</strong> o <strong>Agregar a pantalla principal</strong>.</li>
                <li>Confirma.</li>
              </ol>
            )}
            <p className="text-xs text-slate-500">
              Si ya la instalaste, búscala en tu pantalla de inicio. Si no aparece la opción, actualiza Chrome.
            </p>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}





