"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { auth } from "@/lib/firebase";
import { onAuthStateChanged, User } from "firebase/auth";

import { QuestionsPanel } from "./panels/QuestionsPanel";
import { ItemsPanel } from "./panels/ItemsPanel";
import { LocationsPanel } from "./panels/LocationsPanel";
import SubAreasPanel from "./panels/SubAreasPanel"; // Import the new panel
import { EncountersPanel } from "./panels/EncountersPanel";
import { StoriesPanel } from "./panels/StoriesPanel";
import { ReportsPanel } from "./panels/ReportsPanel";
import { ExplanationsPanel } from "./panels/ExplanationsPanel";
import { LoadingTipsPanel } from "./panels/LoadingTipsPanel";
import { SpecialFightsPanel } from "./panels/SpecialFightsPanel";
import { AssetManagerPanel } from "./panels/AssetManagerPanel";
import { ExportCenterPanel } from "./panels/ExportCenterPanel";
import { AccessCodesPanel } from "./panels/AccessCodesPanel";
import { TabButton } from "./components/TabButton";

const GM_EMAILS = [
  "oliveru1996@gmail.com",
];

const isGMUser = (email?: string | null) => !!email && GM_EMAILS.includes(email.toLowerCase().trim());

type ActiveTab =
  | "questions"
  | "locations"
  | "subareas"
  | "encounters"
  | "items"
  | "stories"
  | "reports"
  | "explanations"
  | "loadingTips"
  | "specialFights"
  | "assets"
  | "exports"
  | "access-codes";

const VALID_TABS = new Set<ActiveTab>([
  "questions",
  "locations",
  "subareas",
  "encounters",
  "items",
  "stories",
  "reports",
  "explanations",
  "loadingTips",
  "specialFights",
  "assets",
  "exports",
  "access-codes",
]);

function resolveInitialTab(rawTab: string | null): ActiveTab {
  if (rawTab && VALID_TABS.has(rawTab as ActiveTab)) {
    return rawTab as ActiveTab;
  }
  return "locations";
}

function GMDashboardContent() {
  const searchParams = useSearchParams();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const [activeTab, setActiveTab] = useState<ActiveTab>(() =>
    resolveInitialTab(searchParams.get("tab"))
  );
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);

  const handleSwitchToQuestions = (questionId?: string) => {
    if (questionId) {
      setSelectedQuestionId(questionId);
    }
    setActiveTab("questions");
  };

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setLoading(false);
    });
    return () => unsub();
  }, []);

  if (loading) return <div className="p-8">Loading...</div>;
  if (!user || !isGMUser(user.email)) return <div className="p-8 text-red-600 font-bold">Access Denied</div>;

  return (
    <main className="min-h-screen p-6 max-w-7xl mx-auto space-y-6 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 transition-colors">
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-gray-200 dark:border-gray-700 pb-4">
        <div>
          <h1 className="text-3xl font-bold">🛠️ GM Dashboard</h1>
          <p className="text-sm text-gray-600 dark:text-gray-300">Master Control Panel</p>
        </div>

        <div className="flex flex-wrap gap-2 bg-gray-100 dark:bg-gray-800 p-1 rounded-xl transition-colors">
          <TabButton label="Reports 🚩" active={activeTab === "reports"} onClick={() => setActiveTab("reports")} />
          <TabButton label="Explanations" active={activeTab === "explanations"} onClick={() => setActiveTab("explanations")} />
          <TabButton label="Questions" active={activeTab === "questions"} onClick={() => setActiveTab("questions")} />
          <TabButton label="Stories" active={activeTab === "stories"} onClick={() => setActiveTab("stories")} />
          <TabButton label="Item Factory" active={activeTab === "items"} onClick={() => setActiveTab("items")} />
          <TabButton label="Locations" active={activeTab === "locations"} onClick={() => setActiveTab("locations")} />
          {/* Add the new Sub-Areas tab button */}
          <TabButton label="Sub-Areas" active={activeTab === "subareas"} onClick={() => setActiveTab("subareas")} />
          <TabButton label="Encounters & Foes" active={activeTab === "encounters"} onClick={() => setActiveTab("encounters")} />
          <TabButton label="⚔️ Special Fights" active={activeTab === "specialFights"} onClick={() => setActiveTab("specialFights")} />
          <TabButton label="📁 Assets" active={activeTab === "assets"} onClick={() => setActiveTab("assets")} />
          <TabButton label="Loading Tips 💭" active={activeTab === "loadingTips"} onClick={() => setActiveTab("loadingTips")} />
          <TabButton label="Access Codes" active={activeTab === "access-codes"} onClick={() => setActiveTab("access-codes")} />
          <TabButton label="Export Center" active={activeTab === "exports"} onClick={() => setActiveTab("exports")} />
        </div>
      </header>

      <div className="bg-gray-50 dark:bg-gray-800/50 p-1 rounded-2xl min-h-[600px] border dark:border-gray-700">
        {activeTab === "reports" && <ReportsPanel onSwitchToQuestions={handleSwitchToQuestions} />}
        {activeTab === "explanations" && (
          <ExplanationsPanel onSwitchToQuestions={handleSwitchToQuestions} />
        )}
        {activeTab === "questions" && (
          <QuestionsPanel 
            initialQuestionId={selectedQuestionId} 
            onClearInitialQuestion={() => setSelectedQuestionId(null)} 
            onSwitchToExplanations={() => setActiveTab("explanations")}
          />
        )}
        {activeTab === "locations" && <LocationsPanel />}
        {/* Render the new SubAreasPanel when the tab is active */}
        {activeTab === "subareas" && <SubAreasPanel />}
        {activeTab === "encounters" && <EncountersPanel />}
        {activeTab === "specialFights" && <SpecialFightsPanel />}
        {activeTab === "assets" && <AssetManagerPanel />}
        {activeTab === "items" && <ItemsPanel />}
        {activeTab === "stories" && <StoriesPanel />}
        {activeTab === "loadingTips" && <LoadingTipsPanel />}
        {activeTab === "access-codes" && <AccessCodesPanel />}
        {activeTab === "exports" && <ExportCenterPanel />}
      </div>
    </main>
  );
}

export default function GMPage() {
  return (
    <Suspense fallback={<div className="p-8">Loading...</div>}>
      <GMDashboardContent />
    </Suspense>
  );
}
