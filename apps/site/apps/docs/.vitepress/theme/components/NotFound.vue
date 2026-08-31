<script setup lang="ts">
import { useData } from 'vitepress';

const { theme } = useData();
const home = (theme.value.mainHome || theme.value.siteBase || '/') as string;
const assetBase = `${String(theme.value.siteBase || '/').replace(/\/+$/, '')}/`;
const logoSrc = `${assetBase}assets/images/logo.png`;
</script>

<template>
	<div class="site-not-found">
		<a class="not-found-brand" :href="home">
			<img class="brand-mark" :src="logoSrc" alt="" width="30" height="30" />
			<span>TrueSpace</span>
		</a>
		<h1>页面不存在</h1>
		<p>TrueSpace 找不到这个页面，它可能已被移动或删除。</p>
		<a class="btn btn-primary" :href="home">回到首页</a>
	</div>
</template>
