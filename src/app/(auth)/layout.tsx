import { BrandLeaf, BrandWordmark } from "@/components/brand/logo";

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen flex">
      {/* Left — Brand Panel */}
      <div className="hidden lg:flex lg:w-1/2 bg-brand-600 flex-col justify-center items-center p-12 relative overflow-hidden">
        <div className="absolute inset-0 bg-gradient-to-br from-brand-700 via-brand-600 to-brand-500 opacity-90" />
        <div className="relative z-10 text-center">
          <div className="w-16 h-16 rounded-full bg-brand-100/15 flex items-center justify-center mx-auto mb-8 backdrop-blur-sm border border-brand-100/20">
            <BrandLeaf className="w-9 h-auto text-[#F4EDDA]" />
          </div>
          <h1 className="text-[#F4EDDA] mb-2">
            <BrandWordmark className="h-16 w-auto mx-auto" />
          </h1>
          <p className="font-body text-sm text-brand-100/50 mt-8 max-w-xs mx-auto leading-relaxed">
            Property Management System
          </p>
        </div>
      </div>

      {/* Right — Form Area */}
      <div className="flex-1 flex items-center justify-center p-6 bg-gray-50">
        <div className="w-full max-w-md">{children}</div>
      </div>
    </div>
  );
}
