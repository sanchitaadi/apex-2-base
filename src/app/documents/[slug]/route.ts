import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

const supabase = createClient(supabaseUrl, supabaseAnonKey);

function slugify(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function resolveSupabaseOriginUrl(rawUrl: string): string {
  const configured = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
  if (!configured) return rawUrl;
  const marker = "/storage/v1/object/public/";
  const idx = rawUrl.indexOf(marker);
  if (idx !== -1) {
    return `${configured}${rawUrl.substring(idx)}`;
  }
  return rawUrl;
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    const cleanSlug = slug
      .replace(/\.pdf$/i, "")
      .toLowerCase();

    const { data, error } = await supabase
      .from("mandatory_public_disclosures")
      .select("id, description, document_url, storage_url, is_active")
      .eq("is_active", true);

    if (error) {
      console.error("Document database error:", error);

      return new Response("Document lookup failed", {
        status: 500,
      });
    }

    const document = (data || []).find((item) => {
      const generatedSlug = slugify(item.description || "");
      return generatedSlug === cleanSlug;
    });

    const sourceUrl = document?.storage_url || document?.document_url;
    if (!sourceUrl) {
      return new Response("Document not found", {
        status: 404,
      });
    }

    const fetchUrl = resolveSupabaseOriginUrl(sourceUrl);
    const pdfResponse = await fetch(fetchUrl);

    if (!pdfResponse.ok) {
      console.error(
        "Supabase PDF fetch failed:",
        pdfResponse.status,
        fetchUrl
      );

      return new Response("Unable to load document", {
        status: 502,
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/pdf",
      "Content-Disposition": "inline",
      "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable",
      "CDN-Cache-Control": "public, max-age=31536000",
      "Vercel-CDN-Cache-Control": "public, max-age=31536000",
      "X-Content-Type-Options": "nosniff",
    };
    const contentLength = pdfResponse.headers.get("content-length");
    if (contentLength) {
      headers["Content-Length"] = contentLength;
    }

    return new Response(pdfResponse.body, {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error("Document route error:", error);

    return new Response("Internal server error", {
      status: 500,
    });
  }
}
