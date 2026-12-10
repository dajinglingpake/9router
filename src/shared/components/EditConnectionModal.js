"use client";

import { useState, useEffect, useRef } from "react";
import PropTypes from "prop-types";
import Modal from "@/shared/components/Modal";
import Input from "@/shared/components/Input";
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import Select from "@/shared/components/Select";
import AccountApiKeyBindingSelect from "./AccountApiKeyBindingSelect";
import { fetchAccountApiKeyBindings, getConnectionApiKeyIds } from "@/shared/utils/accountApiKeyBindingOptions.js";
import AzureDeploymentPoolFields from "@/shared/components/AzureDeploymentPoolFields";
import { getAzureDeploymentPool, parseAzureDeploymentNames } from "open-sse/providers/azureDeployment.js";

function localDateInput(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export default function EditConnectionModal({ isOpen, connection, proxyPools, onSave, onClose, onReconnect }) {
  const [formData, setFormData] = useState({
    name: "",
    priority: 1,
    maxConcurrency: 0,
    requestIntervalMinSeconds: 0,
    requestIntervalMaxSeconds: 0,
    accountCooldownMinSeconds: 30,
    accountCooldownMaxSeconds: 30,
    apiKey: "",
    accountExpiresAt: "",
  });
  const [exclusiveApiKeyIds, setExclusiveApiKeyIds] = useState([]);
  const [bindingData, setBindingData] = useState(null);
  const [bindingError, setBindingError] = useState("");
  const bindingRequest = useRef(null);
  const [azureData, setAzureData] = useState({
    azureEndpoint: "",
    apiVersion: "2024-10-01-preview",
    deployment: "",
    deploymentMode: "fixed",
    deploymentNames: "",
    organization: "",
  });
  const azurePool = parseAzureDeploymentNames(azureData.deploymentNames);
  const [cloudflareData, setCloudflareData] = useState({ accountId: "" });
  const [awsData, setAwsData] = useState({ profile: "", region: "", accessKeyId: "", sessionToken: "" });
  const [clearAwsSessionToken, setClearAwsSessionToken] = useState(false);
  const [openaiAdminKey, setOpenaiAdminKey] = useState("");
  const [clearOpenaiAdminKey, setClearOpenaiAdminKey] = useState(false);
  const [region, setRegion] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  useEffect(() => {
    if (connection) {
      setOpenaiAdminKey("");
      setClearOpenaiAdminKey(false);
      setFormData({
        name: connection.name || "",
        priority: connection.priority || 1,
        maxConcurrency: connection.maxConcurrency || 0,
        requestIntervalMinSeconds: (Number(connection.minRequestIntervalMs) || 0) / 1000,
        requestIntervalMaxSeconds: (Number(connection.maxRequestIntervalMs) || Number(connection.minRequestIntervalMs) || 0) / 1000,
        accountCooldownMinSeconds: (Number(connection.accountCooldownMinMs) || 30000) / 1000,
        accountCooldownMaxSeconds: (Number(connection.accountCooldownMaxMs) || 30000) / 1000,
        apiKey: "",
        accountExpiresAt: localDateInput(connection.accountExpiresAt),
      });
      // Load Azure-specific data if present
      if (connection.provider === "azure" && connection.providerSpecificData) {
        setAzureData({
          azureEndpoint: connection.providerSpecificData.azureEndpoint || "",
          apiVersion: connection.providerSpecificData.apiVersion || "2024-10-01-preview",
          deployment: connection.providerSpecificData.deployment || "",
          deploymentMode: connection.providerSpecificData.deploymentMode === "pool" ? "pool" : "fixed",
          deploymentNames: getAzureDeploymentPool(connection.providerSpecificData).join(", "),
          organization: connection.providerSpecificData.organization || "",
        });
      }
      if (connection.provider === "cloudflare-ai" && connection.providerSpecificData) {
        setCloudflareData({ accountId: connection.providerSpecificData.accountId || "" });
      }
      if (AI_PROVIDERS?.[connection.provider]?.credentialForm === "aws") {
        const psd = connection.providerSpecificData || {};
        setAwsData({
          profile: psd.profile || "",
          region: psd.region || "",
          accessKeyId: psd.accessKeyId || "",
          sessionToken: "",
        });
        setClearAwsSessionToken(false);
      }
      // Load region for providers that support it (e.g. xiaomi-tokenplan)
      const providerCfg = AI_PROVIDERS?.[connection.provider];
      if (providerCfg?.regions) {
        const savedRegion = connection.providerSpecificData?.region || providerCfg.defaultRegion || providerCfg.regions[0]?.id || "";
        setRegion(savedRegion);
      }
      setTestResult(null);
      setValidationResult(null);
      setSaveError("");
    }
  }, [connection, isOpen]);

  const connectionId = connection?.id;
  useEffect(() => {
    setBindingData(null);
    setBindingError("");
    setExclusiveApiKeyIds([]);
    if (!isOpen || !connectionId) return;
    const controller = new AbortController();
    bindingRequest.current = controller;
    fetchAccountApiKeyBindings(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setExclusiveApiKeyIds(getConnectionApiKeyIds(data.bindings, connectionId));
      setBindingData(data);
    }).catch(() => {
      if (!controller.signal.aborted) setBindingError("无法加载 API Key 绑定，请重新打开编辑窗口。");
    });
    return () => controller.abort();
  }, [connectionId, isOpen]);

  const isOAuth = connection?.authType === "oauth";
  const isAzure = connection?.provider === "azure";
  const isCloudflareAi = connection?.provider === "cloudflare-ai";
  const usesAwsCredentialForm = AI_PROVIDERS?.[connection?.provider]?.credentialForm === "aws";
  const isCompatible = connection
    ? (isOpenAICompatibleProvider(connection.provider) || isAnthropicCompatibleProvider(connection.provider))
    : false;
  const providerRegions = connection ? (AI_PROVIDERS?.[connection.provider]?.regions || null) : null;

  // Build providerSpecificData for region-aware providers
  const buildRegionSpecificData = () => {
    if (providerRegions && region) return { ...((connection?.providerSpecificData) || {}), region };
    return undefined;
  };

  // The server keeps a saved session token when this password field is blank. Other empty
  // fields still clear their saved values so a profile can be switched to static keys.
  const buildAwsSpecificData = () => ({
    profile: awsData.profile.trim(),
    region: awsData.region.trim(),
    accessKeyId: awsData.accessKeyId.trim(),
    sessionToken: clearAwsSessionToken ? null : awsData.sessionToken.trim(),
  });

  const handleTest = async () => {
    if (!connection?.provider) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/providers/${connection.id}/test`, { method: "POST" });
      const data = await res.json();
      setTestResult(data.valid ? "success" : "failed");
    } catch {
      setTestResult("failed");
    } finally {
      setTesting(false);
    }
  };

  const handleValidate = async () => {
    if (!connection?.provider || !formData.apiKey) return;
    setValidating(true);
    setValidationResult(null);
    try {
      const res = await fetch("/api/providers/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: connection.provider,
          apiKey: formData.apiKey,
          ...(isAzure ? { providerSpecificData: azureData } : {}),
          ...(isCloudflareAi ? { providerSpecificData: cloudflareData } : {}),
          ...(usesAwsCredentialForm ? { providerSpecificData: buildAwsSpecificData() } : {}),
          ...(providerRegions ? { providerSpecificData: buildRegionSpecificData() } : {}),
        }),
      });
      const data = await res.json();
      setValidationResult(data.valid ? "success" : "failed");
    } catch {
      setValidationResult("failed");
    } finally {
      setValidating(false);
    }
  };

  const handleSubmit = async () => {
    if (!connection) return;
    const bindingSignal = bindingRequest.current?.signal;
    setSaving(true);
    setSaveError("");
    try {
      const updates = {
        name: formData.name,
        priority: formData.priority,
        maxConcurrency: formData.maxConcurrency,
        minRequestIntervalMs: Math.round(Math.max(0, Math.min(60, Number(formData.requestIntervalMinSeconds) || 0)) * 1000),
        maxRequestIntervalMs: Math.round(Math.max(0, Math.min(60, Number(formData.requestIntervalMaxSeconds) || 0)) * 1000),
        accountCooldownMinMs: Math.round(Math.max(1, Math.min(3600, Number(formData.accountCooldownMinSeconds) || 30)) * 1000),
        accountCooldownMaxMs: Math.round(Math.max(1, Math.min(3600, Number(formData.accountCooldownMaxSeconds) || 30)) * 1000),
        accountExpiresAt: formData.accountExpiresAt ? new Date(formData.accountExpiresAt).toISOString() : null,
      };
      if (connection.provider === "openai") {
        if (clearOpenaiAdminKey) updates.openaiAdminKey = null;
        else if (openaiAdminKey.trim()) updates.openaiAdminKey = openaiAdminKey.trim();
      }
      if (!isOAuth && formData.apiKey) {
        updates.apiKey = formData.apiKey;
        let isValid = validationResult === "success";
        if (!isValid) {
          try {
            setValidating(true);
            setValidationResult(null);
            const res = await fetch("/api/providers/validate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                provider: connection.provider,
                apiKey: formData.apiKey,
                ...(isAzure ? { providerSpecificData: azureData } : {}),
                ...(isCloudflareAi ? { providerSpecificData: cloudflareData } : {}),
                ...(usesAwsCredentialForm ? { providerSpecificData: buildAwsSpecificData() } : {}),
                ...(providerRegions ? { providerSpecificData: buildRegionSpecificData() } : {}),
              }),
            });
            const data = await res.json();
            isValid = !!data.valid;
            setValidationResult(isValid ? "success" : "failed");
          } catch {
            setValidationResult("failed");
          } finally {
            setValidating(false);
          }
        }
        if (isValid) {
          updates.testStatus = "active";
          updates.lastError = null;
          updates.lastErrorAt = null;
        }
      }
      
      // Add Azure-specific data if this is an Azure connection
      if (isAzure) {
        updates.providerSpecificData = {
          ...connection.providerSpecificData,
          azureEndpoint: azureData.azureEndpoint,
          apiVersion: azureData.apiVersion,
          deployment: azureData.deployment,
          deploymentMode: azureData.deploymentMode,
          ...(azureData.deploymentMode === "pool" ? { enabledModels: azurePool } : {}),
          ...(azureData.deploymentMode === "fixed" && connection.providerSpecificData?.deploymentMode === "pool" ? { enabledModels: [] } : {}),
          organization: azureData.organization,
        };
      }
      if (isCloudflareAi) {
        updates.providerSpecificData = { accountId: cloudflareData.accountId };
      }
      if (usesAwsCredentialForm) {
        updates.providerSpecificData = buildAwsSpecificData();
      }
      // Persist updated region for region-aware providers
      if (providerRegions && region) {
        updates.providerSpecificData = buildRegionSpecificData();
      }
      
      if (bindingData) {
        const initialIds = getConnectionApiKeyIds(bindingData.bindings, connectionId);
        if (exclusiveApiKeyIds.length !== initialIds.length || exclusiveApiKeyIds.some(id => !initialIds.includes(id))) {
          updates.exclusiveApiKeyIds = exclusiveApiKeyIds;
        }
      }
      await onSave(updates);
    } catch (error) {
      setSaveError(error.message || "保存失败，请重试。");
      if (!bindingSignal?.aborted) {
        const data = await fetchAccountApiKeyBindings(bindingSignal).catch(() => null);
        if (data && !bindingSignal?.aborted) {
          setBindingData(data);
          setBindingError("");
          setExclusiveApiKeyIds(getConnectionApiKeyIds(data.bindings, connectionId));
        }
      }
    } finally {
      setSaving(false);
    }
  };

  if (!connection) return null;

  return (
    <Modal isOpen={isOpen} title="Edit Connection" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={isOAuth ? "Account name" : "Production Key"}
        />
        {isOpen && <AccountApiKeyBindingSelect
          connection={connection}
          data={bindingData}
          error={bindingError}
          value={exclusiveApiKeyIds}
          onChange={setExclusiveApiKeyIds}
          disabled={saving}
        />}
        <Input label="账号到期时间" type="datetime-local" value={formData.accountExpiresAt}
          onChange={e => setFormData({ ...formData, accountExpiresAt: e.target.value })}
          hint="可手动填写；留空使用上游订阅记录。不会修改登录凭证的有效期。" />
        {isOAuth && connection.email && (
          <div className="bg-sidebar/50 p-3 rounded-lg">
            <p className="text-sm text-text-muted mb-1">Email</p>
            <p className="font-medium">{connection.email}</p>
          </div>
        )}
        <Input
          label="Priority"
          type="number"
          value={formData.priority}
          onChange={(e) => setFormData({ ...formData, priority: Number.parseInt(e.target.value, 10) || 1 })}
        />
        <Input
          label="Max concurrent requests"
          type="number"
          min="0"
          max="1000"
          value={formData.maxConcurrency}
          onChange={(e) => setFormData({ ...formData, maxConcurrency: Math.max(0, Number.parseInt(e.target.value, 10) || 0) })}
          hint="0 means unlimited."
        />
        <Input
          label="Request interval minimum (seconds)"
          type="number"
          min="0"
          max="60"
          step="0.1"
          value={formData.requestIntervalMinSeconds}
          onChange={(e) => setFormData({ ...formData, requestIntervalMinSeconds: Math.max(0, Math.min(60, Number.parseFloat(e.target.value) || 0)) })}
          hint="0 means disabled. Retries are included."
        />
        <Input
          label="Request interval maximum (seconds)"
          type="number"
          min="0"
          max="60"
          step="0.1"
          value={formData.requestIntervalMaxSeconds}
          onChange={(e) => setFormData({ ...formData, requestIntervalMaxSeconds: Math.max(0, Math.min(60, Number.parseFloat(e.target.value) || 0)) })}
          hint="Each upstream attempt waits a random interval in this range."
        />
        <Input
          label="Account cooldown minimum (seconds)"
          type="number"
          min="1"
          max="3600"
          step="1"
          value={formData.accountCooldownMinSeconds}
          onChange={(e) => setFormData({ ...formData, accountCooldownMinSeconds: Math.max(1, Math.min(3600, Number.parseFloat(e.target.value) || 1)) })}
          hint="Used for transient upstream 502/503 errors."
        />
        <Input
          label="Account cooldown maximum (seconds)"
          type="number"
          min="1"
          max="3600"
          step="1"
          value={formData.accountCooldownMaxSeconds}
          onChange={(e) => setFormData({ ...formData, accountCooldownMaxSeconds: Math.max(1, Math.min(3600, Number.parseFloat(e.target.value) || 1)) })}
          hint="The actual cooldown is randomized between minimum and maximum."
        />

        {!isOAuth && (
          <>
            <div className="flex gap-2">
              <Input
                label="API Key"
                type="password"
                value={formData.apiKey}
                onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
                placeholder="Enter new API key"
                hint="Leave blank to keep the current API key."
                className="flex-1"
              />
              <div className="pt-6">
                <Button onClick={handleValidate} disabled={!formData.apiKey || validating || saving} variant="secondary">
                  {validating ? "Checking..." : "Check"}
                </Button>
              </div>
            </div>
            {validationResult && (
              <Badge variant={validationResult === "success" ? "success" : "error"}>
                {validationResult === "success" ? "Valid" : "Invalid"}
              </Badge>
            )}
          </>
        )}

        {connection.provider === "openai" && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <Input
              label="Admin Key（用量查询，可选）"
              type="password"
              autoComplete="new-password"
              value={openaiAdminKey}
              disabled={clearOpenaiAdminKey}
              onChange={(e) => setOpenaiAdminKey(e.target.value)}
              placeholder={connection.hasOpenaiAdminKey ? "已配置，留空保留；输入新值替换" : "输入 OpenAI Admin Key"}
              hint="保存后可在配额管理查看组织本月用量和已消费金额。模型调用继续使用上方的 API Key。"
            />
            {connection.hasOpenaiAdminKey && (
              <label className="flex items-center gap-2 text-xs text-text-muted">
                <input type="checkbox" checked={clearOpenaiAdminKey} onChange={(e) => setClearOpenaiAdminKey(e.target.checked)} />
                保存时清除已配置的 Admin Key
              </label>
            )}
          </div>
        )}

        {isAzure && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Azure OpenAI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="Azure Endpoint"
                value={azureData.azureEndpoint}
                onChange={(e) => setAzureData({ ...azureData, azureEndpoint: e.target.value })}
                placeholder="https://your-resource.openai.azure.com"
                hint="Your Azure OpenAI resource endpoint URL"
              />
              <Input
                label="Deployment Name"
                value={azureData.deployment}
                onChange={(e) => setAzureData({ ...azureData, deployment: e.target.value })}
                placeholder="gpt-4"
                hint="The deployment name in your Azure resource"
              />
              <Input
                label="API Version"
                value={azureData.apiVersion}
                onChange={(e) => setAzureData({ ...azureData, apiVersion: e.target.value })}
                placeholder="2024-10-01-preview"
                hint="Azure OpenAI API version to use"
              />
              <AzureDeploymentPoolFields data={azureData} onChange={setAzureData} />
              <Input
                label="Organization"
                value={azureData.organization}
                onChange={(e) => setAzureData({ ...azureData, organization: e.target.value })}
                placeholder="Organization ID"
                hint="Required for billing"
              />
            </div>
          </div>
        )}

        {usesAwsCredentialForm && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">AWS Bedrock Credentials</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="AWS Profile (SSO — recommended)"
                value={awsData.profile}
                onChange={(e) => setAwsData({ ...awsData, profile: e.target.value })}
                placeholder="my-sso-profile"
                hint="Clear this to use static keys instead; a profile takes precedence."
              />
              <Input
                label="Region"
                value={awsData.region}
                onChange={(e) => setAwsData({ ...awsData, region: e.target.value })}
                placeholder="us-east-1"
              />
              <Input
                label="Access Key ID (only for static keys)"
                value={awsData.accessKeyId}
                onChange={(e) => setAwsData({ ...awsData, accessKeyId: e.target.value })}
                placeholder="AKIA..."
              />
              <Input
                label="Session Token (only for temporary ASIA… keys)"
                type="password"
                value={awsData.sessionToken}
                onChange={(e) => setAwsData({ ...awsData, sessionToken: e.target.value })}
                placeholder="FwoGZXIvYXdz..."
                hint="Leave blank to keep the saved token. Enter a new token to replace it."
                disabled={clearAwsSessionToken}
              />
              <label className="flex items-center gap-2 text-sm text-text-muted">
                <input
                  type="checkbox"
                  checked={clearAwsSessionToken}
                  onChange={(e) => {
                    setClearAwsSessionToken(e.target.checked);
                    if (e.target.checked) setAwsData({ ...awsData, sessionToken: "" });
                  }}
                />
                Remove saved session token
              </label>
            </div>
          </div>
        )}

        {providerRegions && (
          <Select
            label="Region"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            options={providerRegions.map((r) => ({ value: r.id, label: r.label }))}
          />
        )}

        {!isCompatible && !isAzure && !isCloudflareAi && (
          <div className="flex items-center gap-3">
            <Button onClick={handleTest} variant="secondary" disabled={testing}>
              {testing ? "Testing..." : "Test Connection"}
            </Button>
            {isOAuth && onReconnect && (
              <Button onClick={() => onReconnect(connection)} variant="secondary" icon="sync" disabled={saving}>
                Reconnect
              </Button>
            )}
            {testResult && (
              <Badge variant={testResult === "success" ? "success" : "error"}>
                {testResult === "success" ? "Valid" : "Failed"}
              </Badge>
            )}
          </div>
        )}

        {saveError && <p role="alert" className="text-sm text-red-500">{saveError}</p>}
        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={saving || (isAzure && azureData.deploymentMode === "pool" && !azurePool.length)}>{saving ? "Saving..." : "Save"}</Button>
          <Button onClick={onClose} variant="ghost" fullWidth>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}

EditConnectionModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  connection: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
    priority: PropTypes.number,
    authType: PropTypes.string,
    provider: PropTypes.string,
    hasOpenaiAdminKey: PropTypes.bool,
    providerSpecificData: PropTypes.object,
  }),
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  })),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  /** Re-runs the provider's OAuth login and refreshes this connection's tokens in place */
  onReconnect: PropTypes.func,
};
