<script setup lang="ts">
import { useData } from 'vitepress';

const { theme } = useData();
const home = (theme.value.mainHome || theme.value.siteBase || '/') as string;
const assetBase = `${String(theme.value.siteBase || '/').replace(/\/+$/, '')}/`;
const logoSrc = `${assetBase}assets/images/logo.png`;
</script>

<template>
	<div class="not-found">
		<a class="not-found-brand" :href="home">
			<img class="brand-mark" :src="logoSrc" alt="" width="30" height="30" />
			<span>TrueSpace</span>
		</a>
		<h1>页面不存在</h1>
		<p>TrueSpace 找不到这个页面，它可能已被移动或删除。</p>
		<a class="nf-btn" :href="home">回到首页</a>
	</div>
</template>

<style scoped>
.not-found {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	min-height: 100vh;
	min-height: 100svh;
	padding: 40px 24px;
	text-align: center;
	background: var(--surface);
}

.not-found-brand {
	display: inline-flex;
	align-items: center;
	gap: 10px;
	margin-bottom: 48px;
	color: var(--on-surface);
	font-family: var(--font-serif);
	font-size: 1.25rem;
	font-weight: 600;
	text-decoration: none;
}

.not-found-brand:hover {
	color: var(--brand-strong);
	text-decoration: none;
}

.brand-mark {
	width: 30px;
	height: 30px;
	display: block;
	border-radius: 6px;
}

h1 {
	margin: 0 0 14px;
	font-family: var(--font-serif);
	font-size: 1.65rem;
	font-weight: 600;
	color: var(--on-surface);
}

p {
	margin: 0 0 32px;
	max-width: 32em;
	color: var(--on-surface-variant);
	font-size: 0.98rem;
}

.nf-btn {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	padding: 10px 22px;
	border-radius: var(--radius-m);
	background: var(--on-surface);
	color: var(--surface);
	font-size: 0.94rem;
	font-weight: 600;
	text-decoration: none;
}
.nf-btn:hover {
	background: #000000;
	color: #ffffff;
	text-decoration: none;
}
</style>
